// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';
import type { Request } from 'express';

import { esriSchema } from './esri-fields.js';
import { EsriHttpError } from './esri-error.filter.js';
import { FeatureServerController } from './featureserver.controller.js';
import type { FeatureServerAccessService, ResolvedService } from './featureserver-access.service.js';

// Operations around the query that ArcGIS Pro calls when it opens an attribute table or a layer:
// queryDomains must answer, and an operation we do not offer must answer in Esri's error shape.

const schema = esriSchema([
  { name: 'status', type: 'string', domain: { type: 'coded-value', values: [{ code: 'o', label: 'Open' }, { code: 'c', label: 'Closed' }] } },
  { name: 'depth', type: 'number', domain: { type: 'range', min: 0, max: 9 } },
  { name: 'note', type: 'string' },
]);

const svc = {
  itemId: 'i',
  title: 'T',
  description: '',
  layers: [{ index: 0, layer: { id: 'a' } }, { index: 1, layer: { id: 'b' } }],
  user: null,
} as unknown as ResolvedService;

function controller(): FeatureServerController {
  const access = {
    service: async () => svc,
    layer: async (_s: ResolvedService, index: string) => {
      if (index !== '0' && index !== '1') throw new NotFoundException('Layer not found.');
      return { index: Number(index), stored: { id: index }, query: { scope: 's', geometryType: null, schema } };
    },
  } as unknown as FeatureServerAccessService;
  return new FeatureServerController(access, {} as never, {} as never);
}

const req = {} as Request;

describe('queryDomains', () => {
  it('lists each domain once, in Esri\'s flat shape, with the field type', async () => {
    const out = (await controller().queryDomainsGet(req, 'svc', { layers: '[0,1]' })) as { domains: Array<Record<string, unknown>> };
    // Both layers use the same fields, so each domain still appears once.
    expect(out.domains).toHaveLength(2);
    expect(out.domains[0]).toMatchObject({
      type: 'codedValue',
      fieldType: 'esriFieldTypeString',
      codedValues: [{ name: 'Open', code: 'o' }, { name: 'Closed', code: 'c' }],
      mergePolicy: 'esriMPTDefaultValue',
      splitPolicy: 'esriSPTDefaultValue',
    });
    expect(out.domains[1]).toMatchObject({ type: 'range', range: [0, 9], fieldType: 'esriFieldTypeDouble' });
  });

  it('covers every layer when none are named, and refuses a bad list or an unknown layer', async () => {
    const all = (await controller().queryDomainsGet(req, 'svc', {})) as { domains: unknown[] };
    expect(all.domains).toHaveLength(2);
    await expect(controller().queryDomainsGet(req, 'svc', { layers: 'zero' })).rejects.toThrow('layers must be a list');
    await expect(controller().queryDomainsGet(req, 'svc', { layers: '[7]' })).rejects.toBeInstanceOf(NotFoundException);
  });
});

describe('an operation the service does not offer', () => {
  it('answers 400 in Esri\'s error shape, not Nest\'s "Cannot GET"', async () => {
    const err = await controller().unsupportedGet(req, 'svc', '0', 'generateRenderer').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EsriHttpError);
    const e = err as EsriHttpError;
    expect(e.getStatus()).toBe(400);
    expect(e.message).toBe('Unable to complete operation.');
    expect(e.details[0]).toContain('generateRenderer');
  });

  it('still says "layer not found" for a layer that does not exist, and cleans the operation name', async () => {
    await expect(controller().unsupportedGet(req, 'svc', '9', 'queryTopFeatures')).rejects.toBeInstanceOf(NotFoundException);
    const e = (await controller().unsupportedGet(req, 'svc', '0', 'x<script>').catch((x: unknown) => x)) as EsriHttpError;
    expect(e.details[0]).not.toContain('<');
  });
});

describe('the query answer ArcGIS Pro reads for its attribute table', () => {
  it('leaves the geometry key out of every feature when geometry is not asked for', async () => {
    const rows = [{ oid: 1, attributes: { OBJECTID: 1, note: 'a' } }, { oid: 2, attributes: { OBJECTID: 2, note: 'b' } }];
    const access = {
      service: async () => svc,
      layer: async () => ({ index: 0, stored: { id: 'a' }, query: { scope: 's', geometryType: 'esriGeometryPoint', schema } }),
    } as unknown as FeatureServerAccessService;
    const query = { features: async () => ({ rows, exceeded: false }) };
    const c = new FeatureServerController(access, query as never, {} as never);
    const out = (await c.queryGet(req, 'svc', '0', {
      outFields: 'OBJECTID,note', where: '1 = 1', f: 'json', returnGeometry: 'false', resultOffset: '0', resultRecordCount: '2000', orderByFields: 'OBJECTID ASC',
    })) as { features: Array<Record<string, unknown>> };
    expect(out.features).toHaveLength(2);
    for (const f of out.features) expect(Object.keys(f)).toEqual(['attributes']);
    // A record with no location is the same: no key, never null and never {}.
    rows.push({ oid: 3, attributes: { OBJECTID: 3, note: 'c' }, geometry: null } as never);
    rows.push({ oid: 4, attributes: { OBJECTID: 4, note: 'd' }, geometry: {} } as never);
    const again = (await c.queryGet(req, 'svc', '0', { outFields: 'OBJECTID,note', returnGeometry: 'true' })) as { features: Array<Record<string, unknown>> };
    expect(again.features.map((f) => 'geometry' in f)).toEqual([false, false, false, false]);
  });
});
