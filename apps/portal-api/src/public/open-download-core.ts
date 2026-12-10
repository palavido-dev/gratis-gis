// SPDX-License-Identifier: AGPL-3.0-or-later
import { createReadStream, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import type { FeatureField, FeatureRecord } from '@gratis-gis/shared-types';

import {
  FORMAT_FOLDER,
  LayerFormatError,
  createSinks,
  type ExportFormat,
  type SinkGeometry,
} from '../org-export/layer-sinks.js';
import { ZipWriter } from '../org-export/zip-writer.js';

/**
 * One-layer downloads for open data (plan/open-data-pages-plan.md).
 *
 * Reuses the org export's format writers, so a downloaded Shapefile or
 * File Geodatabase is exactly what the org export produces. Nothing is
 * cached: each download is built from the live layer, so a layer that is
 * unshared, edited or clipped never leaves a stale copy behind.
 *
 * Nest-free so a spec can drive it without a database.
 */

export const OPEN_DOWNLOAD_FORMATS = ['geojson', 'csv', 'shapefile', 'gdb'] as const;
export type OpenDownloadFormat = (typeof OPEN_DOWNLOAD_FORMATS)[number];

export function isOpenDownloadFormat(value: unknown): value is OpenDownloadFormat {
  return typeof value === 'string' && (OPEN_DOWNLOAD_FORMATS as readonly string[]).includes(value);
}

const FORMAT_INFO: Record<OpenDownloadFormat, { ext: string; type: string }> = {
  geojson: { ext: 'geojson', type: 'application/geo+json' },
  csv: { ext: 'csv', type: 'text/csv; charset=utf-8' },
  shapefile: { ext: 'zip', type: 'application/zip' },
  gdb: { ext: 'zip', type: 'application/zip' },
};

/** Thrown when the layer has more features than one download may hold. */
export class DownloadTooLargeError extends Error {}
/** Thrown when the client hung up; the work stops. */
export class DownloadAbortedError extends Error {}

export interface BuildArgs {
  format: OpenDownloadFormat;
  /** File stem, already safe (see `slug`). */
  stem: string;
  geometryType: SinkGeometry;
  fields: FeatureField[];
  batches: () => AsyncIterable<FeatureRecord[]>;
  /** Empty directory the files are built in. */
  workDir: string;
  maxFeatures: number;
  signal?: AbortSignal | undefined;
}

export interface BuiltDownload {
  /** The file to send. */
  path: string;
  /** Name for Content-Disposition. */
  fileName: string;
  contentType: string;
  featureCount: number;
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

export async function buildLayerDownload(args: BuildArgs): Promise<BuiltDownload> {
  const { format, stem, workDir } = args;
  mkdirSync(workDir, { recursive: true });
  const sink = createSinks([format as ExportFormat], workDir)[0]!;
  const writer = await sink.open({
    name: stem,
    geometryType: args.geometryType,
    fields: args.fields,
  });
  let count = 0;
  try {
    for await (const batch of args.batches()) {
      if (args.signal?.aborted) throw new DownloadAbortedError('The client went away');
      count += batch.length;
      if (count > args.maxFeatures) {
        throw new DownloadTooLargeError(
          `This layer has more than ${args.maxFeatures.toLocaleString('en-US')} features. Use the API links on the page to read it in pages.`,
        );
      }
      await writer.write(batch);
    }
    await writer.end();
    await sink.finish();
  } catch (err) {
    await writer.discard().catch(() => undefined);
    await sink.finish().catch(() => undefined);
    throw err;
  }

  const info = FORMAT_INFO[format];
  const fileName = `${stem}.${info.ext}`;
  if (format === 'geojson' || format === 'csv') {
    return { path: join(workDir, writer.file), fileName, contentType: info.type, featureCount: count };
  }

  // Shapefile and File Geodatabase are several files: zip them.
  const folder = join(workDir, FORMAT_FOLDER[format]);
  const zipPath = join(workDir, 'download.zip');
  const zip = new ZipWriter(zipPath);
  for (const file of filesUnder(folder)) {
    await zip.addStream(relative(folder, file), createReadStream(file));
  }
  for (const extra of sink.extraFiles()) {
    await zip.addBuffer(extra.path.slice(FORMAT_FOLDER[format].length + 1), extra.text);
  }
  await zip.finish();
  return { path: zipPath, fileName, contentType: info.type, featureCount: count };
}

export { LayerFormatError };
