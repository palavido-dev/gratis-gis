// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import type { FeatureRecord } from '@gratis-gis/shared-types';

import { buildExport, type ExportItem, type ExportSource } from './export-builder.js';
import { photoDescriptors } from './photo-descriptors.js';

const ORG = '11111111-1111-1111-1111-111111111111';
const KEY = `feature-attachment/o/${ORG}/22222222-2222-2222-2222-222222222222`;
const DESC = { name: 'p.jpg', mimeType: 'image/jpeg', sizeBytes: 5, key: KEY, url: `/x/${KEY}` };

describe('photoDescriptors', () => {
  it('finds descriptors in arrays and in JSON text', () => {
    expect(photoDescriptors({ a: [DESC] })).toHaveLength(1);
    expect(photoDescriptors({ a: JSON.stringify([DESC]) })[0]!.key).toBe(KEY);
    expect(photoDescriptors({ a: [{ key: 'item-file/x' }] })).toHaveLength(0);
  });
});

describe('export: map-path form photos', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'export-photos-spec-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('adds a photo found only in feature attributes to the attachments folder', async () => {
    const item: ExportItem = {
      id: '33333333-3333-4333-8333-333333333333',
      type: 'data_layer',
      title: 'Photos',
      description: '',
      tags: [],
      ownerId: 'u1',
      ownerUsername: 'owner',
      access: 'private',
      license: null,
      createdAt: new Date('2026-01-01'),
      updatedAt: new Date('2026-01-01'),
      data: {
        version: 3,
        layers: [
          {
            id: 'l',
            name: 'Photos',
            geometryType: 'point',
            fields: [{ name: 'photos', label: 'Photos', type: 'string', nullable: true }],
          },
        ],
      },
      shares: [],
    };
    const feature = {
      type: 'Feature',
      id: '00000000-0000-4000-8000-000000000001',
      geometry: { type: 'Point', coordinates: [1, 1] },
      properties: { photos: JSON.stringify([DESC]) },
    } as unknown as FeatureRecord;
    const source: ExportSource = {
      items: [item],
      users: [],
      groups: [],
      members: [],
      attachmentCount: 0,
      layerFeatures: () => (async function* () { yield [feature]; })(),
      attachments: () => (async function* () {})(),
      openObject: async () => ({ body: Readable.from([Buffer.from('hello')]), size: 5 }),
    };
    const zipPath = join(dir, 'out.zip');
    await buildExport({
      workDir: join(dir, 'layers'),
      zipPath,
      org: { id: ORG, name: 'Org', slug: 'org' },
      scope: 'user',
      formats: ['csv'],
      requestedBy: { id: 'u1', username: 'owner' },
      source,
      progress: () => undefined,
    });
    const names = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' }).split('\n');
    expect(names.some((n) => n.startsWith('attachments/') && n.endsWith('/p.jpg'))).toBe(true);
    expect(names).toContain('attachments/attachments.csv');
  });
});
