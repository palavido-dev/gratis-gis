// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../../auth/auth-sync.service.js';
import type { EsriField } from '../../featureserver/esri-fields.js';
import { geojsonToEsri, type FilterGeometry } from '../../featureserver/esri-geometry.js';
import type { EsriQuery, SpatialRel } from '../../featureserver/esri-query-params.js';
import { FeatureServerEditService, type LayerEdits } from '../../featureserver/featureserver-edit.service.js';
import { FeatureServerAccessService, type ResolvedService, type StoredLayer } from '../../featureserver/featureserver-access.service.js';
import { FeatureServerQueryService, type QueryLayer } from '../../featureserver/featureserver-query.service.js';
import { OgcServiceError } from '../ogc-exception.js';
import { ogcLocalName, parseOgcLayerName } from '../ogc-names.js';
import type { WmtsLayerInfo } from '../wmts/wmts-core.js';
import { WmtsService } from '../wmts/wmts.service.js';
import { DEFAULT_SRS, type ParsedGml, type SrsName } from './gml.js';
import { WFS_MAX_PAGE, geometryProperty, wfsFields, type DescribedType, type GetFeatureRequest, type OutRow } from './wfs-core.js';
import { oidOfResourceId, parseFilter } from './wfs-filter.js';
import type { TransactionRequest, TransactionSummary, TxValue } from './wfs-transaction.js';

const TYPE_NOT_FOUND = (name: string) => new OgcServiceError('InvalidParameterValue', `Feature type ${name} not found`, 'typeNames');

export interface ResolvedType {
  /** `L<itemId>__<layerKey>` */
  local: string;
  svc: ResolvedService;
  index: number;
  stored: StoredLayer;
  query: QueryLayer;
}

export interface FeaturePage {
  type: ResolvedType;
  rows: OutRow[];
  fields: EsriField[];
  srs: SrsName;
  /** Null when not counted: only the first page, or a last page, has an exact count without one. */
  numberMatched: number | null;
  /** True when more features follow this page. */
  more: boolean;
  /** The page size used, after the server cap. */
  pageSize: number;
}

function envelopeGeometry(b: GetFeatureRequest['bbox'] & object): FilterGeometry {
  const c = b.coords;
  // Axis order follows the CRS: latitude first for the EPSG:4326 URN forms.
  const [x0, y0, x1, y1] = b.srs.latFirst ? [c[1], c[0], c[3], c[2]] : [c[0], c[1], c[2], c[3]];
  const [xa, xb] = x0 <= x1 ? [x0, x1] : [x1, x0];
  const [ya, yb] = y0 <= y1 ? [y0, y1] : [y1, y0];
  return {
    geojson: JSON.stringify({ type: 'Polygon', coordinates: [[[xa, ya], [xb, ya], [xb, yb], [xa, yb], [xa, ya]]] }),
    rings: false,
    wkid: null,
  };
}

/** An FeatureServer query with every option off, for callers that set only what they need. */
export function plainQuery(over: Partial<EsriQuery>): EsriQuery {
  return {
    format: 'json',
    where: { t: 'const', value: true },
    objectIds: null,
    outFields: [],
    returnGeometry: true,
    outSr: 4326,
    inSr: 4326,
    geometry: null,
    spatialRel: 'intersects',
    offset: 0,
    count: WFS_MAX_PAGE,
    orderBy: [],
    idsOnly: false,
    countOnly: false,
    extentOnly: false,
    distinct: false,
    statistics: null,
    groupBy: [],
    maxAllowableOffset: null,
    geometryPrecision: null,
    ...over,
  };
}

/** The envelope of a box, as a filter geometry in the box's own coordinate system. */
export function boxGeometry(minx: number, miny: number, maxx: number, maxy: number): FilterGeometry {
  return {
    geojson: JSON.stringify({ type: 'Polygon', coordinates: [[[minx, miny], [maxx, miny], [maxx, maxy], [minx, maxy], [minx, miny]]] }),
    rings: false,
    wkid: null,
  };
}

/**
 * The layers a WFS service offers and the features behind each request.
 *
 * Nothing here decides access on its own. Signed-in callers resolve a
 * layer through FeatureServerAccessService (ItemsService.get and
 * featureScopeFor: the same checks as every other feature read) and
 * anonymous callers see public items under the public tier clip. Rows
 * come from FeatureServerQueryService, which applies every clip to every
 * query, and the filter becomes a structured WhereNode whose values are
 * always bound, never SQL text.
 */
@Injectable()
export class WfsService {
  constructor(
    private readonly access: FeatureServerAccessService,
    private readonly queries: FeatureServerQueryService,
    private readonly layers: WmtsService,
    private readonly edits: FeatureServerEditService,
  ) {}

  private readonly log = new Logger(WfsService.name);

  list(user: AuthUser | null, itemId?: string, orgSlug?: string): Promise<WmtsLayerInfo[]> {
    return user ? this.layers.listSignedIn(user, itemId) : this.layers.listPublic(itemId, orgSlug);
  }

  /** A feature type by its public name, with the caller's clips. Throws OgcServiceError when missing or hidden. */
  async resolve(user: AuthUser | null, typeName: string, onlyItem?: string): Promise<ResolvedType> {
    const parsed = parseOgcLayerName(typeName);
    if (!parsed || (onlyItem && parsed.itemId !== onlyItem)) throw TYPE_NOT_FOUND(typeName);
    try {
      const svc = await this.access.service(user, parsed.itemId);
      const hit = parsed.layerKey === null ? svc.layers[0] : svc.layers.find((l) => l.layer.id === parsed.layerKey);
      if (!hit || hit.layer.geometryType === null) throw TYPE_NOT_FOUND(typeName);
      const { index, stored, query } = await this.access.layer(svc, String(hit.index), 'read');
      return { local: ogcLocalName(svc.itemId, stored.id), svc, index, stored, query };
    } catch (e) {
      if (e instanceof NotFoundException || e instanceof ForbiddenException) throw TYPE_NOT_FOUND(typeName);
      throw e;
    }
  }

  async describe(user: AuthUser | null, typeNames: string[] | null, onlyItem?: string): Promise<DescribedType[]> {
    if (typeNames === null) {
      const all = await this.list(user, onlyItem);
      const out: DescribedType[] = [];
      for (const l of all) {
        try {
          out.push(this.described(await this.resolve(user, l.name, onlyItem)));
        } catch (e) {
          if (!(e instanceof OgcServiceError)) throw e;
        }
      }
      return out;
    }
    const out: DescribedType[] = [];
    for (const n of typeNames) out.push(this.described(await this.resolve(user, n, onlyItem)));
    return out;
  }

  /**
   * A WFS-T transaction, applied through the same edit path as FeatureServer
   * applyEdits, so validation, attribute rules, own-rows policy, locks, the
   * edit window, cascade deletes and the change log all hold. It is all or
   * nothing. Within one layer the inserts, updates and deletes are applied
   * together, in the order FeatureServer applies them.
   */
  async transact(user: AuthUser, tx: TransactionRequest, onlyItem?: string): Promise<TransactionSummary> {
    interface Group {
      type: ResolvedType;
      adds: Array<{ attributes: Record<string, unknown>; geometry?: Record<string, unknown> }>;
      updates: Array<{ attributes: Record<string, unknown>; geometry?: Record<string, unknown> }>;
      deletes: number[];
      addHandles: Array<string | null>;
      updateHandles: Array<string | null>;
      deleteHandles: Array<string | null>;
    }
    const groups = new Map<string, Group>();
    const groupOf = async (typeName: string): Promise<Group> => {
      const type = await this.resolve(user, typeName, onlyItem);
      const hit = groups.get(type.local);
      if (hit) return hit;
      const g: Group = { type, adds: [], updates: [], deletes: [], addHandles: [], updateHandles: [], deleteHandles: [] };
      groups.set(type.local, g);
      return g;
    };
    const shape = async (g: Group, props: TxValue[], isUpdate = false): Promise<{ attributes: Record<string, unknown>; geometry?: Record<string, unknown> }> => {
      const attributes: Record<string, unknown> = {};
      let geometry: Record<string, unknown> | undefined;
      const geomName = geometryProperty(g.type.query.schema);
      for (const p of props) {
        if (p.name === geomName) {
          if (!p.geometry) {
            if (p.value !== null && p.value.trim() !== '') throw new OgcServiceError('InvalidParameterValue', `${p.name} takes a GML geometry`, p.name);
            // An update cannot clear a geometry, and silently keeping it would look like success.
            if (isUpdate) throw new OgcServiceError('OptionNotSupported', `Removing the geometry (${p.name}) is not supported`, p.name);
            continue;
          }
          geometry = await this.esriGeometry(g.type, p.geometry, p.name);
        } else {
          if (p.geometry) throw new OgcServiceError('InvalidParameterValue', `${p.name} is not a geometry property`, p.name);
          attributes[p.name] = p.value;
        }
      }
      return geometry ? { attributes, geometry } : { attributes };
    };

    for (const op of tx.ops) {
      const g = await groupOf(op.typeName);
      if (op.kind === 'insert') {
        g.adds.push(await shape(g, op.props));
        g.addHandles.push(op.handle);
      } else if (op.kind === 'update') {
        const changes = await shape(g, op.props, true);
        for (const oid of op.oids) {
          g.updates.push({ ...changes, attributes: { ...changes.attributes, [g.type.query.schema.oidField]: oid } });
          g.updateHandles.push(op.handle);
        }
      } else {
        for (const oid of op.oids) {
          g.deletes.push(oid);
          g.deleteHandles.push(op.handle);
        }
      }
    }

    const list = [...groups.values()];
    const svc = list[0]!.type.svc;
    if (list.some((g) => g.type.svc.itemId !== svc.itemId)) {
      throw new OgcServiceError('OptionNotSupported', 'A transaction may change one data layer item only. Send one transaction per item', 'typeName');
    }
    const edits = list.map((g) => ({ layer: String(g.type.index), edits: { adds: g.adds, updates: g.updates, deletes: g.deletes } satisfies LayerEdits }));
    let results;
    try {
      results = await this.edits.apply(svc, edits, { useGlobalIds: false, rollbackOnFailure: true });
    } catch (e) {
      if (e instanceof ForbiddenException || e instanceof NotFoundException) {
        throw new OgcServiceError('OperationProcessingFailed', e.message, undefined, 403);
      }
      throw e;
    }

    // Under rollback, one failed action fails every action. Report the one that failed for its own reason.
    const failures: Array<{ handle: string | null; message: string; code: number }> = [];
    results.forEach((r, k) => {
      const g = list[k]!;
      const note = (rs: typeof r.addResults, handles: Array<string | null>) =>
        rs.forEach((x, i) => {
          if (!x.success) failures.push({ handle: handles[i] ?? null, message: x.error?.description ?? 'The change was not applied', code: x.error?.code ?? 0 });
        });
      note(r.addResults, g.addHandles);
      note(r.updateResults, g.updateHandles);
      note(r.deleteResults, g.deleteHandles);
    });
    if (failures.length > 0) {
      const f = failures.find((x) => x.code !== 1000) ?? failures[0]!;
      throw new OgcServiceError('OperationProcessingFailed', `${f.message} Nothing was changed.`, f.handle ?? undefined);
    }

    const inserted: TransactionSummary['inserted'] = [];
    let updated = 0;
    let deleted = 0;
    results.forEach((r, k) => {
      const g = list[k]!;
      r.addResults.forEach((x, i) => {
        if (x.objectId !== null) inserted.push({ handle: g.addHandles[i] ?? null, rid: `${g.type.local}.${x.objectId}` });
      });
      updated += r.updateResults.length;
      deleted += r.deleteResults.length;
    });
    this.log.log(`WFS-T by ${user.id} on ${svc.itemId}: ${inserted.length} inserted, ${updated} updated, ${deleted} deleted`);
    return { inserted, updated, deleted };
  }

  private async esriGeometry(type: ResolvedType, g: ParsedGml, name: string): Promise<Record<string, unknown>> {
    try {
      await this.queries.checkSr(g.srs.epsg);
    } catch (e) {
      if (e instanceof BadRequestException) throw new OgcServiceError('InvalidParameterValue', `The coordinate system EPSG:${g.srs.epsg} is not known to this server`, name);
      throw e;
    }
    const kind = type.query.geometryType;
    const e = kind === null ? null : geojsonToEsri(g.geojson as never, kind);
    if (!e) {
      // geojsonToEsri answers null for a shape of the wrong kind and for one with no coordinates.
      const empty = Array.isArray((g.geojson as { coordinates?: unknown }).coordinates) && !hasCoordinates((g.geojson as { coordinates: unknown }).coordinates);
      throw new OgcServiceError(
        'InvalidParameterValue',
        empty ? `The geometry of ${name} has no coordinates` : `The geometry of ${name} does not fit this layer's geometry type`,
        name,
      );
    }
    return { ...e, spatialReference: { wkid: g.srs.epsg } };
  }

  private described(t: ResolvedType): DescribedType {
    return { local: t.local, schema: t.query.schema, geometryType: t.query.geometryType };
  }

  /** The number of features a GetFeature would match, for resultType=hits. */
  async hits(user: AuthUser | null, req: GetFeatureRequest, onlyItem?: string): Promise<{ type: ResolvedType; numberMatched: number }> {
    const type = await this.resolve(user, req.typeName, onlyItem);
    const q = await this.build(type, req, 0, 1);
    return { type, numberMatched: await this.queries.count(type.query, q) };
  }

  async features(user: AuthUser | null, req: GetFeatureRequest, onlyItem?: string): Promise<FeaturePage> {
    const type = await this.resolve(user, req.typeName, onlyItem);
    const pageSize = Math.min(req.count ?? WFS_MAX_PAGE, WFS_MAX_PAGE);
    const q = await this.build(type, req, req.startIndex, pageSize);
    if (pageSize === 0) {
      // COUNT=0 asks for the number only: no members and nothing to page to.
      return { type, rows: [], fields: q.outFields, srs: req.srs ?? DEFAULT_SRS, numberMatched: await this.queries.count(type.query, { ...q, offset: 0 }), more: false, pageSize };
    }
    const page = await this.queries.features(type.query, q);
    // A full count on every page of a big layer is wasteful. The first page is counted; a last page knows the total; the pages between say `unknown`.
    const numberMatched = !page.exceeded ? (page.rows.length === 0 && req.startIndex > 0 ? null : req.startIndex + page.rows.length) : req.startIndex === 0 ? await this.queries.count(type.query, { ...q, offset: 0 }) : null;
    const rows: OutRow[] = page.rows.map((r) => ({
      oid: r.oid,
      attributes: r.attributes,
      geojson: (r.geojson as OutRow['geojson']) ?? null,
    }));
    return { type, rows, fields: q.outFields, srs: req.srs ?? DEFAULT_SRS, numberMatched, more: page.exceeded, pageSize };
  }

  private async build(type: ResolvedType, req: GetFeatureRequest, offset: number, count: number): Promise<EsriQuery> {
    const schema = type.query.schema;
    const srs = req.srs ?? DEFAULT_SRS;
    // Unknown coordinate systems are refused with a clear message rather than failing in SQL.
    await this.queries.checkSr(srs.epsg);

    let where: EsriQuery['where'] = { t: 'const', value: true };
    let objectIds: number[] | null = null;
    let geometry: FilterGeometry | null = null;
    let spatialRel: SpatialRel = 'intersects';
    let inSr = 4326;

    if (req.filter) {
      const f = parseFilter(req.filter, schema, type.local);
      where = f.where;
      objectIds = f.objectIds;
      if (f.spatial) {
        geometry = f.spatial.geometry;
        spatialRel = f.spatial.rel;
        inSr = f.spatial.srs.epsg;
      }
    }
    if (req.resourceIds) {
      objectIds = req.resourceIds.map((r) => oidOfResourceId(r, type.local)).filter((v): v is number => v !== null);
    }
    if (req.bbox) {
      await this.queries.checkSr(req.bbox.srs.epsg);
      geometry = envelopeGeometry(req.bbox);
      spatialRel = 'envelope';
      inSr = req.bbox.srs.epsg;
    }
    if (geometry) await this.queries.checkSr(inSr);

    const all = wfsFields(schema);
    let outFields = all;
    if (req.propertyNames) {
      const want = new Set(req.propertyNames.map((p) => p.replace(/^.*[/:]/, '').toLowerCase()));
      const geomName = geometryProperty(schema).toLowerCase();
      for (const w of want) {
        if (w !== geomName && !all.some((f) => f.name.toLowerCase() === w)) {
          throw new OgcServiceError('InvalidParameterValue', `The feature type has no property named ${w}`, 'PropertyName');
        }
      }
      outFields = all.filter((f) => want.has(f.name.toLowerCase()));
    }
    return {
      format: 'json',
      where,
      objectIds,
      outFields,
      returnGeometry: true,
      outSr: srs.epsg,
      inSr,
      geometry,
      spatialRel,
      offset,
      count,
      orderBy: [],
      idsOnly: false,
      countOnly: false,
      extentOnly: false,
      distinct: false,
      statistics: null,
      groupBy: [],
      maxAllowableOffset: null,
      geometryPrecision: null,
    };
  }
}

/** FeatureServer code reports bad input as a 400; WFS reports it as an exception. */
export function wfsErrorFrom(e: unknown): OgcServiceError | null {
  if (e instanceof OgcServiceError) return e;
  if (e instanceof BadRequestException) {
    const m = e.getResponse();
    const text = typeof m === 'string' ? m : ((m as { message?: unknown }).message ?? e.message);
    return new OgcServiceError('InvalidParameterValue', Array.isArray(text) ? text.join(' ') : String(text));
  }
  return null;
}

/** True when a GeoJSON coordinates value holds at least one position. */
function hasCoordinates(c: unknown): boolean {
  if (!Array.isArray(c)) return false;
  if (c.length > 0 && typeof c[0] === 'number') return c.length >= 2;
  return c.some(hasCoordinates);
}
