// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';
import type { Request } from 'express';

import { esriSchema } from './esri-fields.js';
import { FeatureServerController } from './featureserver.controller.js';
import type { FeatureServerAccessService, ResolvedService } from './featureserver-access.service.js';

// The list of every layer, which the ArcGIS Pro add-in reads to map a layer number to a layer. A layer
// the caller may not see is left out of it, and must not fail the call or show that it exists.

const schema = esriSchema([{ name: 'note', type: 'string' }]);

const svc = {
  itemId: 'i',
  title: 'T',
  description: '',
  layers: [
    { index: 0, layer: { id: 'visits' } },
    { index: 1, layer: { id: 'secret' } },
    { index: 2, layer: { id: 'signs' } },
  ],
  user: null,
} as unknown as ResolvedService;

function controller(failure: Error = new NotFoundException('Layer not found.')): FeatureServerController {
  const access = {
    service: async () => svc,
    canEdit: () => false,
    layer: async (_s: ResolvedService, index: string) => {
      if (index === '1') throw failure;
      const id = index === '0' ? 'visits' : 'signs';
      return { index: Number(index), stored: { id, title: id }, query: { scope: 's', geometryType: null, schema } };
    },
  } as unknown as FeatureServerAccessService;
  return new FeatureServerController(access, {} as never, {} as never);
}

describe('the list of layers', () => {
  it('leaves out a layer the caller may not see and keeps the rest, with their own numbers', async () => {
    const out = (await controller().layers({} as Request, 'svc')) as { layers: unknown[]; tables: Array<Record<string, unknown>> };
    expect(out.layers).toEqual([]);
    expect(out.tables.map((t) => [t.id, t.gratisLayerId])).toEqual([[0, 'visits'], [2, 'signs']]);
    expect(JSON.stringify(out)).not.toContain('secret');
  });

  it('still fails on an error that is not "not found"', async () => {
    await expect(controller(new Error('database down')).layers({} as Request, 'svc')).rejects.toThrow('database down');
  });
});
