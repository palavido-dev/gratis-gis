// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FeatureField, FeatureRecord } from '@gratis-gis/shared-types';

import {
  DownloadTooLargeError,
  buildLayerDownload,
  isOpenDownloadFormat,
} from './open-download-core.js';

const FIELDS = [
  { name: 'Name', label: 'Name', type: 'string', nullable: true },
  { name: 'n', label: 'N', type: 'number', nullable: true },
] as FeatureField[];

function points(count: number): FeatureRecord[] {
  return Array.from({ length: count }, (_, i) => ({
    type: 'Feature',
    id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    geometry: { type: 'Point', coordinates: [i, i] },
    properties: { Name: `site ${i}`, n: i },
  })) as unknown as FeatureRecord[];
}

async function* batches(all: FeatureRecord[], size = 2): AsyncGenerator<FeatureRecord[]> {
  for (let i = 0; i < all.length; i += size) yield all.slice(i, i + size);
}

describe('open download core', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'open-dl-spec-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('accepts only the four formats', () => {
    expect(['geojson', 'csv', 'shapefile', 'gdb'].every(isOpenDownloadFormat)).toBe(true);
    expect(isOpenDownloadFormat('geopackage')).toBe(false);
    expect(isOpenDownloadFormat(undefined)).toBe(false);
  });

  it('writes GeoJSON with every feature', async () => {
    const out = await buildLayerDownload({
      format: 'geojson',
      stem: 'sites',
      geometryType: 'point',
      fields: FIELDS,
      batches: () => batches(points(5)),
      workDir: dir,
      maxFeatures: 100,
    });
    expect(out.fileName).toBe('sites.geojson');
    expect(out.featureCount).toBe(5);
    const json = JSON.parse(readFileSync(out.path, 'utf8')) as { features: unknown[] };
    expect(json.features).toHaveLength(5);
  });

  it('writes CSV with a header and one row per feature', async () => {
    const out = await buildLayerDownload({
      format: 'csv',
      stem: 'sites',
      geometryType: 'point',
      fields: FIELDS,
      batches: () => batches(points(3)),
      workDir: dir,
      maxFeatures: 100,
    });
    const lines = readFileSync(out.path, 'utf8').trim().split('\r\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('global_id');
  });

  it.each(['shapefile', 'gdb'] as const)('zips %s', async (format) => {
    const out = await buildLayerDownload({
      format,
      stem: 'sites',
      geometryType: 'point',
      fields: FIELDS,
      batches: () => batches(points(4)),
      workDir: dir,
      maxFeatures: 100,
    });
    expect(out.fileName).toBe('sites.zip');
    expect(out.featureCount).toBe(4);
    // A zip starts with the local file header signature.
    expect(readFileSync(out.path).subarray(0, 4).toString('hex')).toBe('504b0304');
  });

  it('refuses a layer past the feature cap', async () => {
    await expect(
      buildLayerDownload({
        format: 'geojson',
        stem: 'big',
        geometryType: 'point',
        fields: FIELDS,
        batches: () => batches(points(10)),
        workDir: dir,
        maxFeatures: 5,
      }),
    ).rejects.toBeInstanceOf(DownloadTooLargeError);
  });
});
