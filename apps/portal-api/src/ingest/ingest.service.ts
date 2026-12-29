// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  PayloadTooLargeException,
} from '@nestjs/common';
import { mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { containedPayloadFile, serverUploadName } from './ingest-disk-path.js';
import { INGEST_MAX_UPLOAD_BYTES } from './ingest-upload-handle.js';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';

import {
  ADDRESS_GEOCODE_LIMITS,
  addressLayerFields,
  featuresFromAddresses,
  planAddressGeocode,
  type AddressColumnPlan,
} from './csv-address.js';
import {
  detectCsvColumnPairFromPrefix,
  detectCsvCoordinates,
  readDelimitedRowsFromFile,
  readDelimitedSample,
  sniffDelimiter,
} from './csv-smart-detect.js';
import {
  featuresFromGeomatch,
  planUsGeomatch,
  type GeomatchPlan,
  type GeomatchResult,
} from './csv-geomatch.js';
import {
  geocodeOne,
  geocodeQueries,
  localNominatimBase,
  nominatimAnswers,
} from './nominatim-search.js';
import {
  managedGeocoderBase,
  managedGeocoderReady,
  openGeocodeAnswers,
  openGeocodeBase,
  openGeocodeQueries,
} from './open-geocode.js';
import { toSqlSafeFieldName } from '@gratis-gis/shared-types';
import { assertZipExpansionBudget, readZipMember } from '../tile-layer/tile-conversion.js';
import { readGpkgFeatureTables } from './gpkg-catalog.js';
import { preferredKmlZipEntry } from './kmz-entry.js';
import { gdalTypeToSimple, normalizeGdalProps } from './gdal-values.js';
import {
  kmlAugmentFor,
  parseKmlExtendedData,
  type KmlExtendedLayer,
} from './kml-extended-data.js';
import {
  DuckDbUnavailableError,
  ParquetUserError,
  collectParquetFromPath,
  isParquetPath,
  probeParquetFromPath,
  streamParquetFromPath,
} from './parquet-reader.js';
import {
  applyGdalNetworkHardening,
  assertAllowedGdalDriver,
  assertSafeGdalOpenPath,
} from './gdal-open-guard.js';
import { loadGdalHardened } from '../common/gdal-load.js';
import {
  FlattenTally,
  HEIGHT_FIELD,
  MEASURE_FIELD,
  flattenGeoJson,
  gdalBaseType,
  gdalTypeHasM,
  gdalTypeHasZ,
  pointHeightAndMeasure,
} from '../common/flatten-2d.js';
import { CollectBudget } from './collect-limits.js';
import {
  approxPropsBytes,
  BatchBudget,
  DEFAULT_BATCH_BYTES,
  DEFAULT_BATCH_ROWS,
} from './batch-budget.js';

/**
 * Opens an uploaded vector file with GDAL and returns a GeoJSON
 * FeatureCollection plus a simple field list.
 *
 * Why GDAL lives on the server and not the browser: File Geodatabase
 * (.gdb) has no robust in-browser parser; OGR reads a dozen more
 * formats for free (GPX, GML, MapInfo TAB, etc.); and the dataset
 * sizes that justify an "ingest this file" workflow (tens of MB,
 * hundreds of thousands of features) belong on the backend anyway.
 *
 * `gdal-async` ships prebuilt Node bindings, so there's no system
 * install step in dev. If the prebuild is missing for the current
 * platform, the import fails and callers get a friendly error.
 */
@Injectable()
export class IngestService {
  private readonly log = new Logger(IngestService.name);

  /** Sanity ceiling shared with the multer config and the resumable
   *  upload (#573). Not a product limit: free disk on the server is
   *  the real one, checked before an upload is accepted. */
  readonly maxBytes = INGEST_MAX_UPLOAD_BYTES;

  async fileToGeoJson(
    buffer: Buffer,
    originalName: string,
  ): Promise<{
    geojson: { type: 'FeatureCollection'; features: unknown[] };
    fields: Array<{ name: string; type: 'string' | 'number' | 'boolean' | 'date' }>;
    driver: string;
    /** Canonical auth-name:code string for the source SRS we
     *  reprojected from (e.g. "EPSG:26911"), or null when the source
     *  file had no SRS declared (rare; we assume 4326 in that case). */
    sourceSrs: string | null;
  }> {
    if (!buffer.length) {
      throw new BadRequestException('Uploaded file is empty.');
    }
    if (buffer.length > this.maxBytes) {
      throw new BadRequestException(
        `File is too large. Current cap is ${this.maxBytes / 1024 / 1024} MB.`,
      );
    }

    // GeoParquet routes through DuckDB, not GDAL: the bundled
    // gdal-async prebuild has no Parquet driver. The reader needs a
    // real file path, so we materialize the buffer the same way the
    // GDAL path does further down.
    if (isParquetPath(originalName)) {
      const tmp = await this.materializeBufferToTemp(buffer, originalName);
      try {
        const out = await collectParquetFromPath(tmp.filePath, undefined);
        return {
          geojson: out.geojson,
          fields: out.fields,
          driver: out.driver,
          sourceSrs: out.sourceSrs,
        };
      } catch (err) {
        throw mapParquetError(err);
      } finally {
        await tmp.cleanup();
      }
    }

    // #160 Smart upload Phase 1: when the upload is a CSV / TSV,
    // try detecting a (latitude, longitude) column pair before
    // falling back to GDAL's CSV driver. GDAL's CSV driver only
    // creates point geometry when the columns are named exactly
    // `latitude` / `longitude` (or via X_POSSIBLE_NAMES env vars
    // we don't set); a real-world CSV with "LAT" / "LNG" or
    // "y_coord" / "x_coord" silently loads as an attribute-only
    // table and produces an empty map. The smart-detect helper
    // returns a Point FeatureCollection when it can identify the
    // pair with high confidence; otherwise we fall through to
    // the original GDAL path so non-CSV formats (and CSVs that
    // are genuinely attribute-only) keep working unchanged.
    if (looksLikeTabularText(originalName)) {
      const detected = detectCsvCoordinates(buffer);
      if (detected.kind === 'detected') {
        this.log.log(
          `Smart-detect found coords in ${originalName}: ` +
            `lat="${detected.latColumn}", lng="${detected.lngColumn}", ` +
            `features=${detected.geojson.features.length}`,
        );
        return {
          geojson: detected.geojson,
          fields: detected.fields,
          driver: 'csv-smart-detect',
          sourceSrs: 'EPSG:4326',
        };
      }
      const geomatch = this.tryUsStateGeomatchBuffer(buffer, originalName);
      if (geomatch) return geomatch;
      const addressed = await this.geocodeAddressBuffer(buffer, originalName);
      if (addressed) return addressed;
    }

    // Write to a temp dir so GDAL can open it by path. Directory-based
    // formats (`.gdb`) are delivered as zips, which GDAL handles via
    // its `/vsizip/` virtual filesystem when we point at the zip.
    //
    // mkdtemp creates a uniquely-named directory atomically with
    // 0700 perms (vs `mkdir(join(tmpdir(), uuid))` which races against
    // a malicious symlink and was flagged by CodeQL js/insecure-
    // temporary-file).
    const dirPath = await mkdtemp(join(tmpdir(), 'gg-ingest-'));
    const filePath = join(dirPath, safeFilename(originalName));
    await writeFile(filePath, buffer);
    try {
      return await this.readVectorFileAtPath(filePath, originalName, buffer);
    } finally {
      // Clean up the scratch dir even if GDAL threw, so we don't
      // accumulate temp files under sustained failure.
      await rm(dirPath, { recursive: true, force: true }).catch(() => {
        this.log.warn(`Failed to remove temp dir ${dirPath}`);
      });
    }
  }

  /**
   * Parse a file that is already on disk. The caller owns the path
   * and deletes it. Used by the upload handlers so a 1 GB county file
   * is not also held in the API heap.
   *
   * Tabular files up to 32 MB still run the coordinate and address
   * detectors, which need the text. Larger files go straight to GDAL
   * at the contained path. `originalName` is only a label. The bytes
   * are read from the server-chosen file, after its real path is
   * checked to be a direct child of the upload directory.
   */
  async fileToGeoJsonFromPath(
    filePath: string,
    originalName: string,
  ): Promise<{
    geojson: { type: 'FeatureCollection'; features: unknown[] };
    fields: Array<{ name: string; type: 'string' | 'number' | 'boolean' | 'date' }>;
    driver: string;
    sourceSrs: string | null;
  }> {
    const safePath = containedPayloadFile(filePath);
    // One open, then size and bytes from that handle. A separate
    // stat() followed by readFile() is a window where the file can
    // be swapped, and it is what CodeQL reports as js/file-system-race.
    const handle = await open(safePath, 'r');
    try {
      const info = await handle.stat();
      if (info.size === 0) {
        throw new BadRequestException('Uploaded file is empty.');
      }
      if (info.size > this.maxBytes) {
        throw new BadRequestException(
          `File is too large. Current cap is ${this.maxBytes / 1024 / 1024} MB.`,
        );
      }
      const TEXT_DETECT_MAX = 32 * 1024 * 1024;
      if (looksLikeTabularText(safePath) && info.size <= TEXT_DETECT_MAX) {
        const buffer = Buffer.alloc(info.size);
        const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
        // The stored name is payload.<ext>. Passing the caller's name
        // here would build another temp path from that name.
        return this.fileToGeoJson(buffer.subarray(0, bytesRead), basename(safePath));
      }
    } finally {
      await handle.close();
    }
    if (isParquetPath(safePath)) {
      try {
        const out = await collectParquetFromPath(safePath, undefined);
        return {
          geojson: out.geojson,
          fields: out.fields,
          driver: out.driver,
          sourceSrs: out.sourceSrs,
        };
      } catch (err) {
        throw mapParquetError(err);
      }
    }
    return this.readVectorFileAtPath(safePath, originalName);
  }

  /** GDAL read of a path the caller already materialised. Does not delete it. */
  private async readVectorFileAtPath(
    filePath: string,
    originalName: string,
    buffer?: Buffer,
  ): Promise<{
    geojson: { type: 'FeatureCollection'; features: unknown[] };
    fields: Array<{ name: string; type: 'string' | 'number' | 'boolean' | 'date' }>;
    driver: string;
    sourceSrs: string | null;
  }> {
    const gdal = await this.loadGdal();
    const openPath = await this.resolveGdalOpenPath(filePath);
    this.assertGdalOpen(openPath, originalName, buffer);

    try {
      // openVector, not gdal.open: it finds lat / lng columns in a CSV
      // too large for the in-memory detector. Plain GDAL gave such a
      // file no geometry, so every row was skipped below.
      const ds = await this.openVector(gdal, openPath, filePath);
      try {
        const layers = ds.layers;
        const layerCount = layers.count();
        if (layerCount === 0) {
          throw new BadRequestException(
            'GDAL opened the file but found no vector layers inside.',
          );
        }
        let skippedNoGeometry = 0;
        // Flatten every layer into one FeatureCollection for v1. A
        // future pass can let the user pick which layer they want.
        const combined: unknown[] = [];
        const budget = new CollectBudget();
        const fieldMap = new Map<
          string,
          { name: string; type: 'string' | 'number' | 'boolean' | 'date' }
        >();
        const usedFieldNames = new Set<string>();
        const fieldRename = new Map<string, string>();
        const drivers = new Set<string>();
        // Capture the first layer's SRS as the "source" SRS. In
        // practice all layers in a single file share an SRS (it's a
        // container-level property for shapefile zips and GDBs),
        // but we note the first so the provenance block has
        // something stable to record.
        let sourceSrs: string | null = null;
        const target4326 = gdal.SpatialReference.fromEPSG(4326);
        const kmlExtended = await this.kmlExtendedFor(ds, filePath);

        for (let i = 0; i < layerCount; i += 1) {
          const layer = layers.get(i);
          drivers.add(layer.ds.driver.description);
          if (sourceSrs === null) sourceSrs = srsAuthCode(layer.srs);
          // Build a per-layer transform from the layer's SRS to 4326.
          // If the layer has no SRS declared we can't transform: we
          // assume the coordinates are already 4326 (the OGC
          // convention for GeoJSON) and skip the transform.
          const xform = buildTransform(gdal, layer.srs, target4326);
          // Capture field definitions once per distinct name.
          const defs = layer.fields;
          const defCount = defs.count();
          for (let f = 0; f < defCount; f += 1) {
            const def = defs.get(f);
            if (!fieldMap.has(def.name)) {
              const safe = registerSafeFieldName(
                def.name,
                usedFieldNames,
                fieldRename,
              );
              fieldMap.set(def.name, {
                name: safe,
                type: gdalTypeToSimple(def.type),
              });
            }
          }
          const kml = kmlAugmentFor(kmlExtended, i, layer);
          for (const extra of kml?.fields ?? []) {
            if (!fieldMap.has(extra.name)) {
              fieldMap.set(extra.name, {
                name: registerSafeFieldName(extra.name, usedFieldNames, fieldRename),
                type: extra.type,
              });
            }
          }
          // Iterate features. `layer.features.forEach` would be nicer
          // but gdal-async's iterator helpers don't always cover every
          // driver; the explicit loop is bulletproof.
          // An explicit loop rather than forEach, so it can yield and
          // stop at the collect cap (collect-limits.ts).
          let featureIndex = 0;
          for (
            let feature = layer.features.first();
            feature;
            feature = layer.features.next()
          ) {
            const extra = kml?.valuesAt(featureIndex);
            featureIndex += 1;
            const geomJson = featureGeomJson(feature, xform);
            if (!geomJson) {
              skippedNoGeometry += 1;
              continue;
            }
            await budget.take();
            const props = remapPropsToSafeNames(
              { ...(feature.fields.toObject() as Record<string, unknown>), ...extra },
              fieldRename,
            );
            combined.push({
              type: 'Feature',
              geometry: geomJson,
              properties: props,
            });
          }
        }

        if (combined.length === 0 && skippedNoGeometry > 0) {
          // Said plainly instead of answering an empty collection,
          // which the editors showed as a successful import of nothing.
          throw new BadRequestException(
            `None of the ${skippedNoGeometry} rows in this file has a location. ` +
              'Add coordinate columns (latitude and longitude) or import it as a table.',
          );
        }
        return {
          geojson: { type: 'FeatureCollection', features: combined },
          fields: [...fieldMap.values()],
          driver: [...drivers].join(', '),
          sourceSrs,
        };
      } finally {
        ds.close();
      }
    } catch (err) {
      if (err instanceof BadRequestException || err instanceof PayloadTooLargeException) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new BadRequestException(`GDAL could not read that file: ${msg}`);
    }
  }

  /**
   * Probe an uploaded file and return per-layer metadata (name,
   * geometry type, fields, feature count) without reading geometry.
   * Lets the builder preview what's in a shapefile zip / KML / GDB
   * before the user commits to adding specific layers.
   *
   * A GDB archive typically has many layers; shapefile zips can too
   * (one per .shp inside the zip). KML/KMZ often has a single layer
   * but sometimes multiple. GeoJSON is always one layer.
   *
   * Reads a file already on disk. The caller owns and removes it.
   */
  async probeFileFromPath(filePath: string): Promise<{
    driver: string;
    layers: Array<{
      name: string;
      geometryType: 'point' | 'line' | 'polygon' | null;
      fields: Array<{
        name: string;
        type: 'string' | 'number' | 'boolean' | 'date';
      }>;
      featureCount: number;
    }>;
  }> {
    // GeoParquet branch. The buffer variant (probeFile) lands here
    // too because it writes to a temp path that keeps the original
    // extension. Single layer, named after the file stem.
    if (isParquetPath(filePath)) {
      try {
        return await probeParquetFromPath(filePath);
      } catch (err) {
        throw mapParquetError(err);
      }
    }
    const geomatch = await this.tryUsGeomatchPlan(filePath);
    if (geomatch) {
      const built = featuresFromGeomatch(geomatch);
      // Count over the whole file, not the planning prefix, so the
      // wizard shows the size the import will have.
      let matched = 0;
      for await (const chunk of this.geomatchFeaturesFromFile(geomatch)) {
        matched += chunk.geojson.features.length;
      }
      return {
        driver: 'csv-geomatch',
        layers: [
          {
            name: geomatch.layerName,
            geometryType: 'polygon',
            fields: built.fields,
            featureCount: matched,
          },
        ],
      };
    }
    const addressed = await this.tryAddressPlan(filePath);
    if (addressed) {
      return {
        driver: 'csv-address',
        layers: [
          {
            name: addressed.layerName,
            geometryType: 'point',
            fields: addressLayerFields(
              addressed,
              (await resolveAddressGeocoder())?.kind === 'open-geocode',
            ),
            featureCount: addressed.rows.length,
          },
        ],
      };
    }
    const gdal = await this.loadGdal();
    const openPath = await this.resolveGdalOpenPath(filePath);
    this.assertGdalOpen(openPath, basename(filePath));
    try {
      const ds = await this.openVector(gdal, openPath, filePath);
      try {
        const layerCount = ds.layers.count();
        if (layerCount === 0) {
          throw new BadRequestException(
            'GDAL opened the file but found no vector layers inside.',
          );
        }
        const driver = ds.driver.description;
        const out: Array<{
          name: string;
          geometryType: 'point' | 'line' | 'polygon' | null;
          fields: Array<{
            name: string;
            type: 'string' | 'number' | 'boolean' | 'date';
          }>;
          featureCount: number;
        }> = [];
        // GPKG-specific: build a quick lookup of which tables the
        // file registers as feature layers vs auxiliary tables. The
        // GeoPackage spec ships an extension model (NGA style
        // extension, etc.) that stamps `nga_*` / `gpkg_*` /
        // `rtree_*` auxiliary tables alongside the actual feature
        // data. GDAL's GPKG driver exposes some of them as
        // zero-geometry layers, which would otherwise show up in
        // the data_layer wizard as anonymous "TABLE" entries
        // alongside the real layers. (Reported by user: a GPKG
        // with one rivers layer + four NGA style tables came in
        // with `rivers` shown as a non-spatial table because GDAL
        // reported its geomType as wkbUnknown.)
        //
        // The fix queries gpkg_contents through the dataset's
        // executeSQL hook (which gdal-async exposes via
        // `dataset.executeSQL`) to keep only tables registered
        // with data_type='features'. Non-GPKG drivers skip this
        // entirely and use the plain layer enumeration.
        const featureTableAllowlist =
          driver === 'GPKG' ? readGpkgFeatureTables(ds) : null;
        const kmlExtended = await this.kmlExtendedFor(ds, filePath);

        for (let i = 0; i < layerCount; i += 1) {
          const layer = ds.layers.get(i);
          if (
            featureTableAllowlist !== null &&
            !featureTableAllowlist.has(layer.name)
          ) {
            // Skip GPKG aux tables (NGA style, gpkg internals,
            // rtree spatial indexes, etc.): gpkg_contents does not
            // list them as feature or user attribute tables.
            continue;
          }
          const fields: Array<{
            name: string;
            type: 'string' | 'number' | 'boolean' | 'date';
          }> = [];
          const usedFieldNames = new Set<string>();
          const fieldRename = new Map<string, string>();
          const defCount = layer.fields.count();
          for (let f = 0; f < defCount; f += 1) {
            const def = layer.fields.get(f);
            fields.push({
              name: registerSafeFieldName(
                def.name,
                usedFieldNames,
                fieldRename,
              ),
              type: gdalTypeToSimple(def.type),
            });
          }
          for (const extra of kmlAugmentFor(kmlExtended, i, layer)?.fields ?? []) {
            fields.push({
              name: registerSafeFieldName(extra.name, usedFieldNames, fieldRename),
              type: extra.type,
            });
          }
          // A point layer with heights or measures keeps them as
          // number fields (the layer tables hold flat shapes). Only
          // when a point really carries one: a KML from Google Earth
          // writes 0 after every position, and a column of zeros
          // helps nobody.
          for (const extra of pointExtraFields(layer, usedFieldNames)) fields.push(extra);
          // Geometry type detection. The declared geomType is
          // authoritative when it's a specific WKB type (Point,
          // LineString, Polygon, etc.). When it's wkbUnknown (0),
          // wkbGeometry (used by GPKG layers registered with the
          // generic 'GEOMETRY' type), or wkbNone (100, attribute-
          // only), the layer's declared type isn't useful and we
          // need to peek at the first feature's actual geometry
          // to decide. Without the peek, a GPKG layer with
          // geometry_type_name='GEOMETRY' shows up as a TABLE in
          // the wizard even though every row carries a real
          // LineString / MultiPolygon / etc. geometry.
          let geometryType = gdalGeomToSimple(layer.geomType);
          if (geometryType === null) {
            geometryType = peekFirstFeatureGeomType(layer);
          }
          out.push({
            name: layer.name,
            geometryType,
            fields,
            // Counting scans the whole file for GeoJSON, CSV and KML;
            // off the event loop for the same reason as the open.
            featureCount: await layer.features.countAsync(),
          });
        }
        if (out.length === 0) {
          throw new BadRequestException(
            'The file contains no spatial layers we can import. Only feature tables (with geometry) are supported.',
          );
        }
        return { driver, layers: out };
      } finally {
        ds.close();
      }
    } catch (err) {
      if (err instanceof BadRequestException || err instanceof PayloadTooLargeException) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      throw new BadRequestException(`GDAL could not read that file: ${msg}`);
    }
  }

  /**
   * Write a multipart upload buffer to a fresh temp dir and return
   * the on-disk path plus a cleanup hook. Used by callers that have
   * a Buffer in hand but want to feed the streaming GDAL reader,
   * which only accepts a path. The cleanup hook should be invoked
   * in a finally block by the caller; failures are swallowed so a
   * crashed cleanup doesn't mask the real error.
   */
  async materializeBufferToTemp(
    buffer: Buffer,
    originalName: string,
  ): Promise<{ filePath: string; cleanup: () => Promise<void> }> {
    if (!buffer.length) {
      throw new BadRequestException('Uploaded file is empty.');
    }
    if (buffer.length > this.maxBytes) {
      throw new BadRequestException(
        `File is too large. Current cap is ${this.maxBytes / 1024 / 1024} MB.`,
      );
    }
    // mkdtemp: atomic + 0700, vs mkdir-after-join which races.
    const dirPath = await mkdtemp(join(tmpdir(), 'gg-ingest-'));
    const filePath = join(dirPath, safeFilename(originalName));
    await writeFile(filePath, buffer);
    const cleanup = async () => {
      await rm(dirPath, { recursive: true, force: true }).catch(() => {
        this.log.warn(`Failed to remove temp dir ${dirPath}`);
      });
    };
    return { filePath, cleanup };
  }

  /**
   * Streaming read of one layer. Walks features
   * in order, invoking `onBatch` every `batchSize` features so the
   * caller can insert rows incrementally instead of buffering the
   * whole layer in JS memory.
   *
   * Why this exists: a county-scale parcel layer (1.4M polygons +
   * 19 attribute fields) blew through Node's 1.5 GB heap when the
   * non-streaming variant tried to materialise the full
   * FeatureCollection. With streaming, peak memory is bounded by
   * batchSize regardless of source dataset size.
   *
   * The callback may return a Promise; we await it before resuming
   * iteration so DB back-pressure naturally throttles GDAL. GDAL's
   * own forEach is synchronous, so we use index-based access
   * (layer.features.get(i)) instead and yield control between
   * batches via `await onBatch(...)`. Features whose geometry
   * decode returns null (rare; corrupt rows in legacy shapefiles)
   * are skipped silently and counted in `processed` so the total
   * matches what GDAL reported up front.
   *
   * Returns metadata about the source after the stream finishes.
   */
  async streamLayerFromPath(
    filePath: string,
    sourceLayer: string | undefined,
    onBatch: (
      batch: Array<{ geometry: unknown; properties: Record<string, unknown> }>,
      progress: { processed: number; total: number },
    ) => Promise<void>,
    opts: {
      batchSize?: number;
      /**
       * Flush a GDAL batch early once its estimated size reaches this
       * many bytes, even below batchSize. See batch-budget.ts.
       */
      batchBytes?: number;
      /**
       * Force table mode: emit every row with a null geometry.
       *
       * Table-ness is a property of the TARGET, not of the file. The
       * source was the only thing consulted (`layer.geomType ===
       * wkbNone`), which is right for a geodatabase table and wrong
       * for everything else: a GeoJSON or CSV of related records
       * reads back as a geometry-bearing layer whose features happen
       * to have none, so every row was skipped and the import
       * reported `inserted: 0` with no error. The caller knows the
       * target layer's geometryType; when that is null it says so
       * here and the source's opinion stops mattering.
       */
      isTable?: boolean;
      /**
       * Stem used as the layer name for a CSV geomatch or address
       * file. This is the name the user picked. It is not the path
       * the bytes were stored under.
       */
      layerLabel?: string;
      /**
       * The field names of the layer the rows are going into, when the
       * caller keeps only those. A point's height and measure are
       * counted as kept only if their field is in this set; without
       * it they are counted as kept (the caller keeps everything).
       */
      targetFields?: ReadonlySet<string>;
    } = {},
  ): Promise<{
    fields: Array<{ name: string; type: 'string' | 'number' | 'boolean' | 'date' }>;
    driver: string;
    layerName: string;
    sourceSrs: string | null;
    total: number;
    /** What the import did to heights and measures, in words; null when it did nothing worth saying. */
    warning?: string | null;
  }> {
    const batchSize = opts.batchSize ?? DEFAULT_BATCH_ROWS;
    // GeoParquet branch: DuckDB streams vector-sized chunks, so peak
    // memory stays bounded by batchSize exactly like the GDAL cursor
    // walk below. The batch and return contracts are identical.
    if (isParquetPath(filePath)) {
      try {
        const streamed = await streamParquetFromPath(filePath, sourceLayer, onBatch, {
          batchSize,
          isTable: opts.isTable === true,
        });
        // The name in the response is the file the user picked. The
        // path on disk is not a label, and a stored path must not be
        // written back into the NDJSON body.
        if (opts.layerLabel) {
          streamed.layerName = uploadLayerStem(opts.layerLabel);
        }
        return streamed;
      } catch (err) {
        throw mapParquetError(err);
      }
    }
    if (opts.isTable !== true) {
      const geomatch = await this.tryUsGeomatchPlan(filePath, opts.layerLabel);
      if (geomatch) {
        if (opts.layerLabel) {
          const layerName = uploadLayerStem(opts.layerLabel);
          if (sourceLayer && sourceLayer !== layerName) {
            throw new BadRequestException(
              `File has no layer named "${sourceLayer}".`,
            );
          }
          return this.streamUsGeomatchLayer(
            { ...geomatch, layerName },
            onBatch,
            batchSize,
          );
        }
        if (sourceLayer && sourceLayer !== geomatch.layerName) {
          throw new BadRequestException(
            `File has no layer named "${sourceLayer}".`,
          );
        }
        return this.streamUsGeomatchLayer(geomatch, onBatch, batchSize);
      }
      const addressed = await this.tryAddressPlan(filePath, opts.layerLabel);
      if (addressed) {
        if (opts.layerLabel) {
          const layerName = uploadLayerStem(opts.layerLabel);
          if (sourceLayer && sourceLayer !== layerName) {
            throw new BadRequestException(
              `File has no layer named "${sourceLayer}".`,
            );
          }
          return this.streamAddressLayer(
            { ...addressed, layerName },
            onBatch,
            batchSize,
          );
        }
        if (sourceLayer && sourceLayer !== addressed.layerName) {
          throw new BadRequestException(
            `File has no layer named "${sourceLayer}".`,
          );
        }
        return this.streamAddressLayer(addressed, onBatch, batchSize);
      }
    }
    const gdal = await this.loadGdal();
    const openPath = await this.resolveGdalOpenPath(filePath);
    this.assertGdalOpen(openPath, basename(filePath));
    const ds = await this.openVector(gdal, openPath, filePath);
    try {
      const layers = ds.layers;
      const count = layers.count();
      if (count === 0) {
        throw new BadRequestException(
          'GDAL opened the file but found no vector layers inside.',
        );
      }
      let targetIdx = -1;
      if (sourceLayer) {
        for (let i = 0; i < count; i += 1) {
          if (layers.get(i).name === sourceLayer) {
            targetIdx = i;
            break;
          }
        }
        if (targetIdx === -1) {
          throw new BadRequestException(
            `File has no layer named "${sourceLayer}".`,
          );
        }
      } else if (count === 1) {
        targetIdx = 0;
      } else {
        throw new BadRequestException(
          `File has ${count} layers. Specify which one via the "sourceLayer" query parameter.`,
        );
      }

      const layer = layers.get(targetIdx);
      const fields: Array<{
        name: string;
        type: 'string' | 'number' | 'boolean' | 'date';
      }> = [];
      const usedFieldNames = new Set<string>();
      const fieldRename = new Map<string, string>();
      const defCount = layer.fields.count();
      for (let f = 0; f < defCount; f += 1) {
        const def = layer.fields.get(f);
        fields.push({
          name: registerSafeFieldName(def.name, usedFieldNames, fieldRename),
          type: gdalTypeToSimple(def.type),
        });
      }
      const kml = kmlAugmentFor(await this.kmlExtendedFor(ds, filePath), targetIdx, layer);
      for (const extra of kml?.fields ?? []) {
        fields.push({
          name: registerSafeFieldName(extra.name, usedFieldNames, fieldRename),
          type: extra.type,
        });
      }
      // The names a point's height and measure are written under, the
      // same ones the probe offered (it registers them after the same
      // fields, in the same order).
      const extraNames = pointExtraNames(layer, usedFieldNames);
      const tally = new FlattenTally();
      const target4326 = gdal.SpatialReference.fromEPSG(4326);
      const xform = buildTransform(gdal, layer.srs, target4326);
      const total = layer.features.count();

      let batch: Array<{
        geometry: unknown;
        properties: Record<string, unknown>;
      }> = [];
      let processed = 0;
      // The caller's target wins; the source's own wkbNone is the
      // fallback for a genuine geodatabase table. See opts.isTable.
      const isTable = opts.isTable === true || layer.geomType === 100;
      // Row count alone let one batch of detailed polygons grow to
      // hundreds of MB (#573). Flush on size too.
      const budget = new BatchBudget(
        batchSize,
        opts.batchBytes ?? DEFAULT_BATCH_BYTES,
      );

      // Cursor walk via first()/next(). gdal-async's
      // `layer.features.get(i)` looks up by FID, NOT by index --
      // GDB layers commonly have non-sequential FIDs (e.g. starting
      // at 1 with deletions creating gaps), so the indexed loop
      // 404s on the first iteration and tears the stream. The
      // forEach variant works because it iterates the cursor under
      // the hood; we drive the same cursor manually so we can yield
      // to the event loop with `await onBatch` between flushes
      // without buffering the whole layer in memory.
      let feature = layer.features.first();
      while (feature) {
        processed += 1;
        const sized = isTable ? null : featureGeomJsonSized(feature, xform);
        const geomJson = sized ? sized.geom : null;
        // Spatial layer with an undecodable geometry: skip silently
        // (matches what the legacy non-streaming path did). For
        // table-mode layers, the absence of geometry is expected and
        // we still emit the row.
        const skip = !isTable && !geomJson;
        if (!skip) {
          const props = remapPropsToSafeNames(
            {
              ...(feature.fields.toObject() as Record<string, unknown>),
              ...kml?.valuesAt(processed - 1),
            },
            fieldRename,
          );
          if (sized) noteFlattened(sized, tally, props, extraNames, opts.targetFields);
          batch.push({
            geometry: isTable ? null : geomJson,
            properties: props,
          });
          if (budget.add((sized?.bytes ?? 0) + approxPropsBytes(props))) {
            await onBatch(batch, { processed, total });
            batch = [];
            budget.reset();
          }
        }
        feature = layer.features.next();
        // #115 P7: yield the event loop every ~256 features. gdal-
        // async's first()/next() and featureGeomJson are SYNCHRONOUS
        // C++ calls -- a tight while-loop over them blocks the Node
        // thread for seconds at a time on county-scale polygon
        // datasets, which starves portal-api of cycles for ANY other
        // request (item GETs, SSR fetches, the import-jobs polling
        // banner, the cancel button itself). Without this yield the
        // import is fast but the rest of the app is unusable while
        // it runs. setImmediate is enough to drain the I/O queue;
        // setTimeout(0) would over-yield. The 256 cadence keeps the
        // throughput cost in the single-digit-percent range while
        // delivering low-double-digit ms event-loop responsiveness.
        if (processed % 256 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      if (batch.length > 0) {
        await onBatch(batch, { processed, total });
      }

      return {
        fields,
        driver: ds.driver.description,
        layerName: layer.name,
        sourceSrs: srsAuthCode(layer.srs),
        total,
        warning: tally.warning(),
      };
    } finally {
      ds.close();
    }
  }

  /**
   * Bytes read from the head of a delimited text file to name its
   * coordinate columns. The detector needs the header plus at most
   * SMART_DETECT_LIMITS.VALIDATION_SAMPLE_ROWS rows, so this is
   * generous even for wide files, and it is a fixed cost regardless
   * of whether the upload is 4 KB or the 1 GB ceiling.
   */
  private static readonly CSV_SNIFF_BYTES = 64 * 1024;

  /**
   * Open a vector dataset, telling GDAL where a delimited file keeps
   * its coordinates when it cannot work that out on its own.
   *
   * GDAL's CSV driver only builds point geometry when the columns are
   * literally named `latitude` / `longitude`, or when it is handed
   * X_POSSIBLE_NAMES / Y_POSSIBLE_NAMES as open options. Nothing set
   * those, so a real-world CSV with LAT / LNG or y_coord / x_coord
   * loaded as an attribute-only table and produced an empty map. The
   * smart-detect helper that solves the naming problem existed and
   * was well tested, but it was only reachable from fileToGeoJson,
   * which no UI path calls; the wizard and the detail-page import
   * both come through probeFileFromPath / streamLayerFromPath. So the
   * product shipped a help article describing a feature with no entry
   * point.
   *
   * The fix keeps the two halves apart. Detection reads a fixed
   * prefix and yields two column names; GDAL then streams the file
   * exactly as it streams every other format. Materialising the whole
   * CSV as a FeatureCollection, which is what fileToGeoJson does,
   * would not survive the 1 GB upload ceiling.
   *
   * `gdal.open()` cannot carry open options (the binding passes NULL
   * to GDALOpenEx), so this goes through the CSV driver directly,
   * which does.
   */
  private async openVector(
    gdal: typeof import('gdal-async'),
    openPath: string,
    filePath: string,
  ): Promise<import('gdal-async').Dataset> {
    // /vsizip/ paths are archives, never a bare delimited file.
    if (looksLikeTabularText(filePath) && !openPath.startsWith('/vsizip/')) {
      const pair = await this.sniffCsvColumns(filePath);
      if (pair) {
        this.log.log(
          `CSV coordinate columns in ${basename(filePath)}: ` +
            `lat="${pair.latColumn}", lng="${pair.lngColumn}"`,
        );
        // KEEP_GEOM_COLUMNS=YES leaves the source lat / lng columns in
        // the attribute table as well. They are the user's data and
        // they asked for a faithful import; dropping them would also
        // make a re-export lossy.
        // Sync on purpose: Driver.openAsync in gdal-async 3.12 drops
        // the open options, and the CSV driver reads only the header
        // on open, so this does not hold the event loop.
        const csvDs = gdal.drivers.get('CSV').open(openPath, 'r', [
          `X_POSSIBLE_NAMES=${pair.lngColumn}`,
          `Y_POSSIBLE_NAMES=${pair.latColumn}`,
          'KEEP_GEOM_COLUMNS=YES',
        ]);
        this.assertGdalDriver(csvDs);
        return csvDs;
      }
    }
    // openAsync runs in GDAL's worker threads. The sync open parsed a
    // whole GeoJSON (or KML, GML) on the API event loop, which then
    // answered no other request for the length of the scan.
    const ds = await gdal.openAsync(openPath);
    this.assertGdalDriver(ds);
    return ds;
  }

  /**
   * Resolve `candidate` and return it only if it lands inside a
   * directory ingest is allowed to read from. Null otherwise.
   *
   * Returns the resolved path rather than a boolean on purpose: the
   * caller must open the value that was checked, not the string that
   * was handed in. Validating one representation of a path and then
   * opening another is the shape that defeats this kind of guard,
   * and it is also what a taint analyser will (correctly) refuse to
   * treat as sanitised.
   *
   * Two roots are legitimate. Staged uploads live under STAGING_DIR
   * when prod sets it (a named volume shared with portal-worker), and
   * everything else, including the mkdtemp `gg-ingest-` dirs the
   * buffer paths create, lives under the OS temp dir.
   *
   * Compared on realpaths, not on `path.resolve` output. Resolving
   * only normalises the string, so a symlink planted under a root and
   * pointing outside it passed as inside while the open followed the
   * link out; and on macOS `/tmp` is itself a link to `/private/tmp`,
   * so the same file spelled two ways compared unequal. The candidate
   * has to exist to be realpathed, which is fine: a file that cannot
   * be resolved cannot be sniffed either, and refusing it here keeps
   * the failure on the guard's side.
   *
   * Compared with path.relative rather than a string prefix, because
   * a prefix test says /tmp/gg-staging-evil is inside /tmp/gg-staging.
   */
  private async resolveInsideIngestRoot(candidate: string): Promise<string | null> {
    let target: string;
    try {
      target = await realpath(candidate);
    } catch {
      return null;
    }
    const staging = process.env.STAGING_DIR?.trim();
    const roots = await Promise.all(
      [tmpdir(), ...(staging ? [staging] : [])].map(async (root) => {
        try {
          return await realpath(root);
        } catch {
          // STAGING_DIR is created on the first upload, so in a fresh
          // container it may not exist yet. Nothing can be inside a
          // directory that does not exist, so falling back to the
          // resolved string for that root alone cannot widen the
          // check; it only keeps a transient ENOENT (a volume that
          // mounts late) from turning into a rejection of every path.
          return resolve(root);
        }
      }),
    );
    const inside = roots.some((root) => {
      const rel = relative(root, target);
      return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
    });
    return inside ? target : null;
  }

  /**
   * Read the head of a delimited file and name its coordinate pair.
   * Returns null when there is no confident pair, which puts the
   * caller back on the plain GDAL path: a CSV that genuinely has no
   * coordinates is a table, and importing it as one is correct.
   */
  private async sniffCsvColumns(
    filePath: string,
  ): Promise<{ latColumn: string; lngColumn: string } | null> {
    // Containment check before opening. Ingest paths are built by the
    // server (join(root, <uuid>, safeFilename(name))) and
    // safeFilename already strips traversal, so this is defence in
    // depth rather than the only guard. It is here because this is
    // the first plain fs sink on the ingest path: every other reader
    // hands the path to GDAL, which a static analyser does not model,
    // so the taint has never been visible before. An unvalidated
    // sink is worth closing even when the value reaching it happens
    // to be clean today, because the thing that changes is the
    // caller.
    const safePath = await this.resolveInsideIngestRoot(filePath);
    if (safePath === null) {
      this.log.warn(
        `Refusing to sniff a path outside the ingest roots: ${basename(
          filePath,
        )}`,
      );
      return null;
    }
    let handle: FileHandle | undefined;
    try {
      // Open the checked value, never the caller's original string.
      handle = await open(safePath, 'r');
      const buf = Buffer.alloc(IngestService.CSV_SNIFF_BYTES);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const truncated = bytesRead === buf.length;
      const pair = detectCsvColumnPairFromPrefix(
        buf.subarray(0, bytesRead),
        truncated,
      );
      if (pair.kind !== 'detected') {
        this.log.debug(
          `No coordinate columns in ${basename(filePath)}: ${pair.reason}`,
        );
        return null;
      }
      return { latColumn: pair.latColumn, lngColumn: pair.lngColumn };
    } catch (err) {
      // Sniffing is an enhancement, never a reason to fail an import.
      this.log.warn(
        `CSV coordinate sniff failed for ${basename(filePath)}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  /**
   * Bytes read when an address column is the only geometry source.
   * Two hundred address rows fit well inside this, and a wider file
   * still stops at ADDRESS_GEOCODE_LIMITS.MAX_ROWS.
   */
  private static readonly ADDRESS_READ_BYTES = 1024 * 1024;

  private tryUsStateGeomatchBuffer(
    buffer: Buffer,
    originalName: string,
  ): {
    geojson: { type: 'FeatureCollection'; features: unknown[] };
    fields: GeomatchPlan['fields'];
    driver: string;
    sourceSrs: string;
  } | null {
    let text = buffer
      .subarray(0, Math.min(buffer.length, IngestService.ADDRESS_READ_BYTES))
      .toString('utf8');
    if (buffer.length > IngestService.ADDRESS_READ_BYTES) {
      const lastBreak = text.lastIndexOf('\n');
      text = lastBreak >= 0 ? text.slice(0, lastBreak) : '';
    }
    const plan = planUsGeomatch(text);
    if (plan.kind === 'none') {
      this.log.debug(`No US geomatch in ${originalName}: ${plan.reason}`);
      return null;
    }
    // Plan from the prefix, then join every row of the buffer. The
    // plan holds at most 5,000 rows of the first 1 MiB, and those were
    // all that was returned.
    const all = readDelimitedSample(buffer.toString('utf8'), Number.MAX_SAFE_INTEGER);
    const detected = featuresFromGeomatch('error' in all ? plan : { ...plan, rows: all.rows });
    if (detected.matched === 0) {
      this.log.debug(`No US geomatch in ${originalName}: no row matched`);
      return null;
    }
    this.log.log(
      `Geomatch found ${detected.boundary} in ${originalName}: ` +
        `column="${detected.column}", matched=${detected.matched}, ` +
        `unmatched=${detected.unmatched}`,
    );
    return {
      geojson: detected.geojson,
      fields: detected.fields,
      driver: 'csv-geomatch',
      sourceSrs: 'EPSG:4326',
    };
  }

  private async tryUsGeomatchPlan(
    filePath: string,
    layerLabel?: string,
  ): Promise<FileGeomatchPlan | null> {
    if (!looksLikeTabularText(filePath)) return null;
    const safePath = await this.resolveInsideIngestRoot(filePath);
    if (safePath === null) return null;
    const text = await this.readDelimitedPrefix(filePath);
    if (text === null) return null;
    const plan = planUsGeomatch(text);
    if (plan.kind === 'none') {
      this.log.debug(
        `No US geomatch in ${basename(filePath)}: ${plan.reason}`,
      );
      return null;
    }
    const source = { sourcePath: safePath, delimiter: sniffDelimiter(text) };
    if (layerLabel) {
      return { ...plan, ...source, layerName: uploadLayerStem(layerLabel) };
    }
    const dot = basename(filePath).lastIndexOf('.');
    const layerName =
      dot > 0 ? basename(filePath).slice(0, dot) : basename(filePath);
    return { ...plan, ...source, layerName };
  }

  /**
   * Join every row of the file to its boundary, a chunk at a time.
   * The plan is made from the first 1 MiB (at most 5,000 rows); the
   * import used to stop there and report success.
   */
  private async *geomatchFeaturesFromFile(
    plan: FileGeomatchPlan,
  ): AsyncGenerator<GeomatchResult> {
    for await (const chunk of readDelimitedRowsFromFile(
      plan.sourcePath,
      IngestService.GEOMATCH_CHUNK_ROWS,
      plan.delimiter,
    )) {
      if (chunk.rows.length === 0) continue;
      yield featuresFromGeomatch({ ...plan, rows: chunk.rows });
    }
  }

  private static readonly GEOMATCH_CHUNK_ROWS = 2_000;

  private async streamUsGeomatchLayer(
    plan: FileGeomatchPlan,
    onBatch: (
      batch: Array<{ geometry: unknown; properties: Record<string, unknown> }>,
      progress: { processed: number; total: number },
    ) => Promise<void>,
    batchSize: number,
  ): Promise<{
    fields: GeomatchPlan['fields'];
    driver: string;
    layerName: string;
    sourceSrs: string;
    total: number;
  }> {
    const fields = featuresFromGeomatch(plan).fields;
    // Two passes over the file: one to count, so the progress total
    // is right from the first event, one to emit.
    let total = 0;
    for await (const chunk of this.geomatchFeaturesFromFile(plan)) {
      total += chunk.geojson.features.length;
    }
    if (total === 0) {
      throw new BadRequestException(
        'No rows matched a US boundary name for geomatch.',
      );
    }
    let processed = 0;
    let batch: Array<{ geometry: unknown; properties: Record<string, unknown> }> =
      [];
    for await (const chunk of this.geomatchFeaturesFromFile(plan)) {
      for (const feature of chunk.geojson.features) {
        processed += 1;
        batch.push({
          geometry: feature.geometry,
          properties: feature.properties,
        });
        if (batch.length >= batchSize) {
          await onBatch(batch, { processed, total });
          batch = [];
        }
      }
    }
    if (batch.length > 0) {
      await onBatch(batch, { processed, total });
    }
    return {
      fields,
      driver: 'csv-geomatch',
      layerName: plan.layerName,
      sourceSrs: 'EPSG:4326',
      total,
    };
  }

  /**
   * Name an address column and confirm the local geocoder answers.
   * Returns null when the file has coordinates, has no address
   * column, or the configured Nominatim is the public service or is
   * down. Those cases stay on the existing GDAL path.
   */
  private async tryAddressPlan(
    filePath: string,
    layerLabel?: string,
  ): Promise<(AddressColumnPlan & { layerName: string }) | null> {
    if (!looksLikeTabularText(filePath)) return null;
    const backend = await resolveAddressGeocoder();
    const text = await this.readDelimitedPrefix(
      filePath,
      backend?.readBytes ?? IngestService.ADDRESS_READ_BYTES,
    );
    if (text === null) return null;
    const plan = planAddressGeocode(text, backend?.maxRows);
    if (plan.kind !== 'address') {
      this.log.debug(
        `No address columns in ${basename(filePath)}: ${plan.reason}`,
      );
      return null;
    }
    if (!backend) {
      this.log.warn(
        'Skipping address geocoding because NOMINATIM_URL is the public Nominatim service.',
      );
      return null;
    }
    if (exceedsAddressRowCap(text, await this.fileSize(filePath), backend.maxRows)) {
      this.log.log(
        `${basename(filePath)} has more than ${backend.maxRows} address rows; importing it as a table instead.`,
      );
      return null;
    }
    if (!(await addressGeocoderAnswers(backend))) {
      this.log.debug(
        `Local geocoder did not answer at ${backend.base}; leaving ${basename(filePath)} on the table path.`,
      );
      return null;
    }
    if (layerLabel) {
      return { ...plan, layerName: uploadLayerStem(layerLabel) };
    }
    const dot = basename(filePath).lastIndexOf('.');
    const layerName =
      dot > 0 ? basename(filePath).slice(0, dot) : basename(filePath);
    return { ...plan, layerName };
  }

  private async fileSize(filePath: string): Promise<number> {
    const safePath = await this.resolveInsideIngestRoot(filePath);
    if (safePath === null) return 0;
    const { stat } = await import('node:fs/promises');
    return (await stat(safePath).catch(() => null))?.size ?? 0;
  }

  private async readDelimitedPrefix(
    filePath: string,
    readBytes: number = IngestService.ADDRESS_READ_BYTES,
  ): Promise<string | null> {
    const safePath = await this.resolveInsideIngestRoot(filePath);
    if (safePath === null) return null;
    let handle: FileHandle | undefined;
    try {
      handle = await open(safePath, 'r');
      const buf = Buffer.alloc(readBytes);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      let text = buf.subarray(0, bytesRead).toString('utf8');
      if (bytesRead === buf.length) {
        const lastBreak = text.lastIndexOf('\n');
        text = lastBreak >= 0 ? text.slice(0, lastBreak) : '';
      }
      return text;
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  private async geocodeAddressBuffer(
    buffer: Buffer,
    originalName: string,
  ): Promise<{
    geojson: { type: 'FeatureCollection'; features: unknown[] };
    fields: AddressColumnPlan['fields'];
    driver: string;
    sourceSrs: string;
  } | null> {
    const backend = await resolveAddressGeocoder();
    if (!backend) return null;
    let text = buffer
      .subarray(0, Math.min(buffer.length, backend.readBytes))
      .toString('utf8');
    if (buffer.length > backend.readBytes) {
      const lastBreak = text.lastIndexOf('\n');
      text = lastBreak >= 0 ? text.slice(0, lastBreak) : '';
    }
    const plan = planAddressGeocode(text, backend.maxRows);
    if (plan.kind !== 'address') return null;
    if (exceedsAddressRowCap(text, buffer.length, backend.maxRows)) return null;
    if (!(await addressGeocoderAnswers(backend))) return null;
    const looked = await this.lookupAddressPlan(plan, originalName);
    if (!looked || looked.built.placed === 0) return null;
    return {
      geojson: { type: 'FeatureCollection', features: looked.built.features },
      fields: looked.built.fields,
      driver: 'csv-address',
      sourceSrs: 'EPSG:4326',
    };
  }

  private async streamAddressLayer(
    plan: AddressColumnPlan & { layerName: string },
    onBatch: (
      batch: Array<{ geometry: unknown; properties: Record<string, unknown> }>,
      progress: { processed: number; total: number },
    ) => Promise<void>,
    batchSize: number,
  ): Promise<{
    fields: AddressColumnPlan['fields'];
    driver: string;
    layerName: string;
    sourceSrs: string;
    total: number;
  }> {
    const looked = await this.lookupAddressPlan(plan, plan.layerName);
    if (!looked || looked.built.placed === 0) {
      throw new BadRequestException(
        'The local geocoder did not match any address in this file. Spreadsheet addresses are sent only to the configured geocoder.',
      );
    }
    const total = plan.rows.length;
    let processed = 0;
    let featureIndex = 0;
    let batch: Array<{ geometry: unknown; properties: Record<string, unknown> }> =
      [];
    for (let i = 0; i < plan.rows.length; i += 1) {
      processed += 1;
      if (looked.hits[i]) {
        const feature = looked.built.features[featureIndex]!;
        featureIndex += 1;
        batch.push({
          geometry: feature.geometry,
          properties: feature.properties,
        });
        if (batch.length >= batchSize) {
          await onBatch(batch, { processed, total });
          batch = [];
        }
      }
    }
    if (batch.length > 0) {
      await onBatch(batch, { processed, total });
    }
    return {
      fields: looked.built.fields,
      driver: 'csv-address',
      layerName: plan.layerName,
      sourceSrs: 'EPSG:4326',
      total,
    };
  }

  private async lookupAddressPlan(
    plan: AddressColumnPlan,
    label: string,
  ): Promise<{
    hits: Array<{ lat: number; lon: number; accuracy?: string | null } | null>;
    built: ReturnType<typeof featuresFromAddresses>;
  } | null> {
    const backend = await resolveAddressGeocoder();
    if (!backend) return null;
    const hits =
      backend.kind === 'open-geocode'
        ? await openGeocodeQueries(fetch, backend.base, plan.queries)
        : await geocodeQueries(plan.queries, (query) =>
            geocodeOne(fetch, backend.base, query),
          );
    const built = featuresFromAddresses(plan, hits, {
      withAccuracy: backend.kind === 'open-geocode',
    });
    this.log.log(
      `Address geocode of ${label} (${backend.kind}): columns="${plan.label}", placed=${built.placed}/${plan.rows.length}`,
    );
    return { hits, built };
  }

  /**
   * gdal-async is a native addon; loading it eagerly would crash the
   * whole portal-api on platforms whose prebuilds are missing. Defer
   * to the first ingest attempt and surface a friendly error if it
   * still fails then.
   */
  private async loadGdal(): Promise<typeof import('gdal-async')> {
    try {
      const gdal = await loadGdalHardened();
      // #234: harden outbound HTTP before any user file is opened.
      applyGdalNetworkHardening(gdal);
      return gdal;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error(`gdal-async failed to load: ${msg}`);
      throw new InternalServerErrorException(
        'Server-side ingest is unavailable because GDAL is not installed. Install the gdal-async native binding or use the client-side upload flow for supported formats.',
      );
    }
  }

  /**
   * Point GDAL at a local file, or at `/vsizip/` for zip uploads.
   * SEC-ingest-zip-budget: refuse zip bombs via the shared central-
   * directory ceiling before VSI walks members.
   */
  private async resolveGdalOpenPath(filePath: string): Promise<string> {
    const lower = filePath.toLowerCase();
    // KMZ is a zip of KML. Opening the archive path needs the LIBKML
    // driver, which the distro GDAL build often omits, and GDAL then
    // reports "not recognized as a supported file format". A shapefile
    // bundle is a .zip. Both go through /vsizip/ after the same
    // expansion budget.
    if (!lower.endsWith('.zip') && !lower.endsWith('.kmz')) return filePath;
    // Same containment pattern as sniffCsvColumns: validate via
    // realpath + relative, then open the returned path (not the
    // caller string). That is what CodeQL treats as sanitised.
    const safePath = await this.resolveInsideIngestRoot(filePath);
    if (safePath === null) {
      throw new BadRequestException(
        'Zip path is outside the ingest roots',
      );
    }
    const fh = await open(safePath, 'r');
    let names: string[];
    try {
      names = await assertZipExpansionBudget(fh);
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : 'Zip archive rejected',
      );
    } finally {
      await fh.close();
    }
    if (lower.endsWith('.kmz')) {
      const member = preferredKmlZipEntry(names);
      if (!member) {
        throw new BadRequestException(
          'This KMZ archive does not contain a KML document.',
        );
      }
      return `/vsizip/${safePath}/${member}`;
    }
    return `/vsizip/${safePath}`;
  }

  /**
   * ExtendedData for a KML or KMZ upload (#573), or [] for anything
   * else. GDAL's KML driver drops these attributes; see
   * kml-extended-data.ts. Never throws: a file we cannot read here
   * still imports with Name and Description, as before.
   */
  private async kmlExtendedFor(
    ds: { driver: { description: string } },
    filePath: string,
  ): Promise<KmlExtendedLayer[]> {
    if (ds.driver.description !== 'KML') return [];
    const lower = filePath.toLowerCase();
    if (!lower.endsWith('.kml') && !lower.endsWith('.kmz')) return [];
    try {
      const safePath = await this.resolveInsideIngestRoot(filePath);
      if (safePath === null) return [];
      let xml: Buffer | null;
      // One handle for the size check and the read, so the file cannot
      // change between them.
      const fh = await open(safePath, 'r');
      try {
        if (lower.endsWith('.kml')) {
          const { size } = await fh.stat();
          xml = size <= KML_EXTENDED_MAX_BYTES ? await fh.readFile() : null;
          if (xml !== null && xml.length > KML_EXTENDED_MAX_BYTES) xml = null;
        } else {
          const member = preferredKmlZipEntry(await assertZipExpansionBudget(fh));
          xml = member ? await readZipMember(fh, member, KML_EXTENDED_MAX_BYTES) : null;
        }
      } finally {
        await fh.close();
      }
      if (xml === null) {
        this.log.warn(
          `KML in ${basename(filePath)} is over ${KML_EXTENDED_MAX_BYTES} bytes; ` +
            'importing Name and Description only',
        );
        return [];
      }
      return parseKmlExtendedData(xml.toString('utf8'));
    } catch (err) {
      this.log.warn(
        `Could not read KML ExtendedData from ${basename(filePath)}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return [];
    }
  }

  /**
   * #234: refuse /vsicurl/ (and VRT/XML that names it) before GDAL
   * dials out past our safeFetch fence.
   */
  private assertGdalOpen(
    openPath: string,
    sourceName: string,
    fileBytes?: Buffer | string | null,
  ): void {
    try {
      assertSafeGdalOpenPath({
        openPath,
        sourceName,
        ...(fileBytes !== undefined ? { fileBytes } : {}),
      });
    } catch (err) {
      throw new BadRequestException(
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /** #234: refuse datasets opened by a driver outside the allowlist. */
  private assertGdalDriver(ds: {
    driver?: { description?: string } | null;
  }): void {
    try {
      assertAllowedGdalDriver(ds.driver?.description ?? '');
    } catch (err) {
      try {
        (ds as { close?: () => void }).close?.();
      } catch {
        /* best-effort close before rejecting */
      }
      throw new BadRequestException(
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

/**
 * Keep tmp filenames predictable and safe for shell-adjacent tools.
 *
 * Defends against path-traversal: the user-supplied name flows into
 * join(tmpdir, ..., safeFilename(name)) so a malicious `../../etc/x`
 * could otherwise escape the temp dir. We:
 *   1. take only the basename so any path segments are stripped,
 *   2. replace every non-[A-Za-z0-9._-] character with `_`,
 *   3. strip leading dots so a literal `..` or `.hidden` can't
 *      survive (a leading dot becomes a single `_`),
 *   4. fall back to upload.bin when the result is empty.
 *
 * The dot stripping is the load-bearing step against `..`-style
 * traversal; the basename strip + char filter handle the rest.
 */
/**
 * Tabular-text recognition for the #160 smart-detect fast path.
 * Returns true for filenames whose extension reads as CSV/TSV-
 * shaped text content. Non-CSV files skip the smart-detect pass
 * and fall straight through to GDAL where they belong.
 */
/** A geomatch plan plus where to read the full file from. */
type FileGeomatchPlan = GeomatchPlan & {
  layerName: string;
  sourcePath: string;
  delimiter: string;
};

/**
 * True when an address file has more rows than the address geocoder
 * takes (`maxRows`), judged from the prefix that was read and the
 * file's size. Such a file goes to the table import with every row,
 * instead of being cut to the first `maxRows` geocoded points with no
 * word.
 */
export function exceedsAddressRowCap(
  prefix: string,
  sizeBytes: number,
  maxRows: number = ADDRESS_GEOCODE_LIMITS.MAX_ROWS,
): boolean {
  if (sizeBytes > Buffer.byteLength(prefix, 'utf8') + 1) return true;
  const sample = readDelimitedSample(prefix, maxRows + 1);
  return !('error' in sample) && sample.rows.length > maxRows;
}

/** Where spreadsheet addresses are looked up, and how many rows it takes. */
export interface AddressGeocoder {
  kind: 'open-geocode' | 'nominatim';
  base: string;
  maxRows: number;
  /** Bytes of the file read to find those rows. */
  readBytes: number;
}

/**
 * OPEN_GEOCODE_URL wins when set. Otherwise the local Nominatim, or
 * null when NOMINATIM_URL names the public service, which is never
 * sent a spreadsheet.
 */
export function addressGeocoder(
  env: NodeJS.ProcessEnv = process.env,
): AddressGeocoder | null {
  const og = openGeocodeBase(env);
  if (og) {
    return {
      kind: 'open-geocode',
      base: og,
      maxRows: ADDRESS_GEOCODE_LIMITS.OPEN_GEOCODE_MAX_ROWS,
      // About 800 bytes a row leaves room for wide spreadsheets.
      readBytes: 8 * 1024 * 1024,
    };
  }
  const nominatim = localNominatimBase(env);
  if (!nominatim) return null;
  return {
    kind: 'nominatim',
    base: nominatim,
    maxRows: ADDRESS_GEOCODE_LIMITS.MAX_ROWS,
    readBytes: 1024 * 1024,
  };
}

/**
 * addressGeocoder, plus the managed geocoder (Admin -> Geocoding) when
 * no OPEN_GEOCODE_URL is set and the managed one answers.
 */
export async function resolveAddressGeocoder(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<AddressGeocoder | null> {
  if (!openGeocodeBase(env)) {
    const managed = managedGeocoderBase(env);
    if (managed && (await managedGeocoderReady(fetchImpl, managed))) {
      return addressGeocoder({ ...env, OPEN_GEOCODE_URL: managed });
    }
  }
  return addressGeocoder(env);
}

function addressGeocoderAnswers(backend: AddressGeocoder): Promise<boolean> {
  return backend.kind === 'open-geocode'
    ? openGeocodeAnswers(fetch, backend.base)
    : nominatimAnswers(fetch, backend.base);
}

function looksLikeTabularText(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.csv') ||
    lower.endsWith('.tsv') ||
    lower.endsWith('.txt')
  );
}

/**
 * Translate parquet-reader errors into the HTTP vocabulary the GDAL
 * branches use. The reader is Nest-free (the Dockerfile requires it
 * standalone to bake the DuckDB spatial extension), so the mapping
 * to HttpExceptions has to happen here: ParquetUserError carries a
 * user-actionable message and surfaces verbatim as a 400, a missing
 * DuckDB binding is a 500 exactly like a missing gdal-async prebuild,
 * and anything else gets the same "could not read that file" framing
 * the GDAL catch blocks produce.
 */
function mapParquetError(err: unknown): Error {
  if (
    err instanceof BadRequestException ||
    err instanceof InternalServerErrorException
  ) {
    return err;
  }
  if (err instanceof ParquetUserError) {
    return new BadRequestException(err.message);
  }
  if (err instanceof DuckDbUnavailableError) {
    return new InternalServerErrorException(err.message);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new BadRequestException(
    `DuckDB could not read that Parquet file: ${msg}`,
  );
}

/**
 * Layer name for a CSV geomatch, address, or Parquet import. Taken
 * from the name the user picked, using the same stem rule as the
 * stored upload name, so the name matches what the probe reported
 * for the stored file. The result cannot be a path.
 */
export function uploadLayerStem(label: string): string {
  const stored = serverUploadName(typeof label === 'string' ? label : '');
  const dot = stored.lastIndexOf('.');
  return dot > 0 ? stored.slice(0, dot) : stored;
}

function safeFilename(name: string): string {
  const fileOnly = basename(name);
  let base = fileOnly.replace(/[^\w.-]/g, '_');
  // Replace any leading-dot run so '..' / '.hidden' cannot escape
  // the temp dir or hide as a dotfile. A single trailing dot is also
  // suspicious on Windows; flatten it.
  base = base.replace(/^\.+/, '_').replace(/(?<!\.)\.+$/, '_');
  return base.length > 0 && base !== '_' ? base : 'upload.bin';
}

/**
 * Reduce a GDAL WKB geometry type (Point, MultiLineString, etc.) to the
 * tri-state we expose in the builder. Returns null when GDAL reports no
 * specific geometry (attribute-only "table" layer inside a GDB or
 * unknown / mixed geometries inside a shapefile).
 *
 * gdal-async hands us `layer.geomType` as a numeric WKB constant
 * (Point=1, LineString=2, Polygon=3, MultiPoint=4, MultiLineString=5,
 * MultiPolygon=6, plus the +1000/+2000/+3000 dimension variants for
 * Z/M/ZM). The earlier implementation only ran a string includes()
 * check, which mapped numeric values to null and surfaced every
 * shapefile in the wizard as a TABLE rather than the polygon /
 * point / line layer it actually was. Now we fold the numeric path
 * into a real switch over the WKB base type and keep the string
 * fallback for environments where gdal-async returns a name.
 */
function gdalGeomToSimple(
  geomType: number | string,
): 'point' | 'line' | 'polygon' | null {
  const n =
    typeof geomType === 'number'
      ? geomType
      : Number.parseInt(String(geomType), 10);
  if (Number.isFinite(n) && n > 0 && n !== 100) {
    // Strip the high-bit EWKB flag and the dimension offsets
    // (Z=+1000, M=+2000, ZM=+3000) so PointZ, PointM, PointZM all
    // collapse to plain Point.
    const masked = n & 0x7fffffff;
    const base = ((masked - 1) % 1000) + 1;
    switch (base) {
      case 1: // Point
      case 4: // MultiPoint
        return 'point';
      case 2: // LineString
      case 5: // MultiLineString
      case 8: // CircularString
      case 9: // CompoundCurve
      case 11: // MultiCurve
      case 13: // Curve
        return 'line';
      case 3: // Polygon
      case 6: // MultiPolygon
      case 10: // CurvePolygon
      case 12: // MultiSurface
      case 14: // Surface
      case 15: // PolyhedralSurface
      case 16: // TIN
      case 17: // Triangle
        return 'polygon';
      default:
        break;
    }
  }
  const s = String(geomType).toLowerCase();
  if (s.includes('point')) return 'point';
  if (s.includes('line') || s.includes('curve')) return 'line';
  if (s.includes('polygon') || s.includes('surface')) return 'polygon';
  return null;
}

/** How many rows peekFirstFeatureGeomType reads before giving up. */
const PEEK_GEOMETRY_ROWS = 1000;

/**
 * Read the first rows' geometry from a GDAL layer and classify the
 * first one found as point / line / polygon. Used when the layer's DECLARED
 * geometry type is unknown (wkbUnknown / wkbGeometry / 'GEOMETRY' in
 * GeoPackage parlance) but the rows themselves carry real
 * geometries. Without this, GPKG layers registered with the
 * generic 'GEOMETRY' type show up as zero-geometry tables.
 *
 * Returns null when the layer has no features or none of them have
 * geometry; in that case the layer probably IS attribute-only.
 */
function peekFirstFeatureGeomType(
  layer: unknown,
): 'point' | 'line' | 'polygon' | null {
  try {
    const l = layer as {
      features: {
        first: () => { geometry: { name: string } | null } | null;
        next: () => { geometry: { name: string } | null } | null;
      };
    };
    // The first row can carry no geometry (a GeoJSON feature with
    // "geometry": null) while the rest do. Look a little further before
    // calling the whole layer a table.
    let feature = l.features.first();
    for (let seen = 0; feature && seen < PEEK_GEOMETRY_ROWS; seen += 1) {
      if (feature.geometry) {
        const kind = gdalGeomToSimple(feature.geometry.name);
        if (kind) return kind;
      }
      feature = l.features.next();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Pull a GeoJSON geometry object out of a gdal feature. gdal-async's
 * `geometry.toJSON()` returns a JSON string, so we parse it; falling
 * back to `toObject()` if the JSON string is ever absent.
 *
 * If a CoordinateTransformation is supplied, the geometry is
 * reprojected in-place into the target SRS before serialization.
 * That's the critical piece for #48: without this, a shapefile in
 * UTM meters (EPSG:26911) would land in PostGIS with 4326 declared
 * but coordinates like `[480000, 3750000]`: off in the Gulf of
 * Guinea when rendered.
 */
function featureGeomJson(
  feature: unknown,
  transform: unknown | null,
): unknown | null {
  return featureGeomJsonSized(feature, transform)?.geom ?? null;
}

/**
 * featureGeomJson plus the length of the GeoJSON text it parsed, so
 * the streaming reader can size its batches without stringifying
 * every geometry a second time.
 */
function featureGeomJsonSized(
  feature: unknown,
  transform: unknown | null,
): FlattenedGeom | null {
  // Local shape-based access to gdal-async's Feature. Typed-through
  // `unknown` at the boundary because the real `gdal.Feature` type
  // constrains `geom.transform` to `CoordinateTransformation`, and
  // we want this helper usable with the transform built by
  // `buildTransform` below which we also type as `unknown` so
  // callers aren't forced to import gdal types.
  const f = feature as {
    getGeometry: () => {
      toJSON: () => string;
      toObject?: () => unknown;
      transform?: (x: unknown) => void;
      wkbType?: number;
      toWKB?: (order?: string, variant?: string) => Uint8Array;
    } | null;
  };
  const geom = f.getGeometry();
  if (!geom) return null;
  if (transform && typeof geom.transform === 'function') {
    try {
      geom.transform(transform);
    } catch {
      // Reprojection can fail on malformed geometries (self-
      // intersecting polygons, empty rings). Drop silently: the
      // caller's feature count reflects what actually made it in.
      return null;
    }
  }
  // What the shape carried beyond x and y. GDAL's own GeoJSON text
  // keeps a height but drops a measure, so a point's measure and
  // height are read from the ISO binary form, where both live.
  const type = typeof geom.wkbType === 'number' ? geom.wkbType : 0;
  const typeZ = gdalTypeHasZ(type);
  const typeM = gdalTypeHasM(type);
  let z: number | null = null;
  let m: number | null = null;
  if ((typeZ || typeM) && gdalBaseType(type) === 1 && typeof geom.toWKB === 'function') {
    try {
      const r = pointHeightAndMeasure(geom.toWKB('LSB', 'ISO'));
      z = r.z;
      m = r.m;
    } catch {
      // Leave both unread: the shape is still imported, flat.
    }
  }
  let text: string | null = null;
  try {
    text = geom.toJSON();
    const parsed: unknown = JSON.parse(text);
    if (parsed == null) return null;
    const flat = flattenGeoJson(parsed);
    return {
      geom: flat.geometry,
      bytes: text.length,
      hadHeight: flat.hadHeight,
      hadMeasure: typeM,
      z,
      m,
    };
  } catch {
    const obj = geom.toObject ? geom.toObject() : null;
    if (obj == null) return null;
    // Rare fallback: size it from the text we got, if any.
    const flat = flattenGeoJson(obj);
    return {
      geom: flat.geometry,
      bytes: text?.length ?? 0,
      hadHeight: flat.hadHeight,
      hadMeasure: typeM,
      z,
      m,
    };
  }
}

/** A shape read from a file, already cut to x and y, with what it carried beyond them. */
interface FlattenedGeom {
  geom: unknown;
  bytes: number;
  /** A real height (not 0) was on at least one position. */
  hadHeight: boolean;
  /** The shape's type carries a measure. */
  hadMeasure: boolean;
  /** A point's height and measure, when it is a point and has them. */
  z: number | null;
  m: number | null;
}

/** How many point features the probe reads to see whether a layer has real heights or measures. */
const POINT_EXTRA_SCAN_LIMIT = 20_000;

/** The field names heights and measures get on a point layer; null for one that cannot have them. */
function pointExtraNames(
  layer: unknown,
  used: Set<string>,
): { z: string | null; m: string | null } {
  const l = layer as { geomType: number };
  const t = l.geomType;
  const point = gdalBaseType(t) === 1 || gdalBaseType(t) === 4;
  return {
    z: point && gdalTypeHasZ(t) ? toSqlSafeFieldName(HEIGHT_FIELD, used) : null,
    m: point && gdalTypeHasM(t) ? toSqlSafeFieldName(MEASURE_FIELD, used) : null,
  };
}

/**
 * The number fields the probe offers for a point layer's heights and
 * measures: a field only when the first 20,000 points hold a real
 * value (a height other than 0, or any measure). The names come from
 * pointExtraNames, so the import writes under the same ones.
 */
function pointExtraFields(
  layer: unknown,
  used: Set<string>,
): Array<{ name: string; type: 'number' }> {
  const names = pointExtraNames(layer, used);
  if (names.z === null && names.m === null) return [];
  const l = layer as {
    features: { first: () => unknown; next: () => unknown };
  };
  let sawZ = false;
  let sawM = false;
  let seen = 0;
  try {
    for (let ft = l.features.first(); ft && seen < POINT_EXTRA_SCAN_LIMIT; ft = l.features.next()) {
      seen += 1;
      const g = (ft as { getGeometry: () => { wkbType?: number; toWKB?: (o?: string, v?: string) => Uint8Array } | null }).getGeometry();
      if (!g || typeof g.toWKB !== 'function') continue;
      const r = pointHeightAndMeasure(g.toWKB('LSB', 'ISO'));
      if (r.z !== null && r.z !== 0) sawZ = true;
      if (r.m !== null) sawM = true;
      if ((sawZ || names.z === null) && (sawM || names.m === null)) break;
    }
    l.features.first();
  } catch {
    return [];
  }
  const out: Array<{ name: string; type: 'number' }> = [];
  if (names.z !== null && sawZ) out.push({ name: names.z, type: 'number' });
  if (names.m !== null && sawM) out.push({ name: names.m, type: 'number' });
  return out;
}

/** Put a point's height and measure on its properties, and count what the flattening took. */
function noteFlattened(
  sized: FlattenedGeom,
  tally: FlattenTally,
  props: Record<string, unknown>,
  names: { z: string | null; m: string | null },
  targetFields: ReadonlySet<string> | undefined,
): void {
  const keeps = (name: string | null): boolean =>
    name !== null && (targetFields === undefined || targetFields.has(name));
  if (sized.z !== null && names.z !== null) props[names.z] = sized.z;
  if (sized.m !== null && names.m !== null) props[names.m] = sized.m;
  if (sized.hadHeight) {
    tally.zFlattened += 1;
    if (sized.z !== null && keeps(names.z)) tally.zKept += 1;
  }
  if (sized.hadMeasure) {
    tally.mFlattened += 1;
    if (sized.m !== null && keeps(names.m)) tally.mKept += 1;
  }
}

/**
 * Build a gdal CoordinateTransformation from a layer's source SRS
 * to EPSG:4326 for ingest. Returns null when:
 *   - the layer has no declared SRS (assume the caller wants no
 *     transform: e.g. already-4326 GeoJSON with no explicit SRS)
 *   - the layer's SRS already IS 4326 (transform would be a no-op)
 *   - building the transform throws (proj lookup failure, etc.)
 * A null return tells featureGeomJson to skip the transform step.
 */
function buildTransform(
  gdal: typeof import('gdal-async'),
  sourceSrs: unknown,
  target4326: unknown,
): unknown | null {
  if (!sourceSrs) return null;
  const srsWithAuth = sourceSrs as {
    getAuthorityName?: () => string | null;
    getAuthorityCode?: () => string | null;
  };
  // Skip transform if source already claims EPSG:4326: cheapest
  // correctness path, and avoids a no-op roundtrip through proj.
  try {
    if (
      srsWithAuth.getAuthorityName?.() === 'EPSG' &&
      srsWithAuth.getAuthorityCode?.() === '4326'
    ) {
      return null;
    }
  } catch {
    /* fall through to build the transform: safer than refusing */
  }
  try {
    return new (gdal as unknown as {
      CoordinateTransformation: new (a: unknown, b: unknown) => unknown;
    }).CoordinateTransformation(sourceSrs, target4326);
  } catch {
    return null;
  }
}

/**
 * Remap GDAL feature property keys onto allowlisted identifiers
 * (SEC-expr-field-allowlist). Shapefile / GPKG names are usually
 * already safe; this catches the rare apostrophe / space case and
 * keeps schema `name` aligned with property keys.
 */
/** Largest KML document we parse for ExtendedData (#573). */
const KML_EXTENDED_MAX_BYTES = 128 * 1024 * 1024;

function remapPropsToSafeNames(
  raw: Record<string, unknown>,
  rename: Map<string, string>,
): Record<string, unknown> {
  // GDAL date objects become ISO strings here, the one place every
  // GDAL read path passes its property bag through.
  const values = normalizeGdalProps(raw);
  if (rename.size === 0) return values;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    out[rename.get(k) ?? k] = v;
  }
  return out;
}

function registerSafeFieldName(
  rawName: string,
  used: Set<string>,
  rename: Map<string, string>,
): string {
  const safe = toSqlSafeFieldName(rawName, used);
  if (safe !== rawName) rename.set(rawName, safe);
  return safe;
}

/**
 * Collapse a gdal SpatialReference into an "EPSG:NNNN" string for
 * the provenance block. When the SRS has no declared authority
 * (some exotic projected CRSes define only a WKT string), fall back
 * to "CRS:unknown" so the UI has something to display.
 */
function srsAuthCode(srs: unknown): string | null {
  if (!srs) return null;
  const s = srs as {
    getAuthorityName?: () => string | null;
    getAuthorityCode?: () => string | null;
  };
  try {
    const auth = s.getAuthorityName?.();
    const code = s.getAuthorityCode?.();
    if (auth && code) return `${auth}:${code}`;
  } catch {
    /* fall through */
  }
  return 'CRS:unknown';
}
