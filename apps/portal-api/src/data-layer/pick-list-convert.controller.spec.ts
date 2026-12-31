// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Convert to pick list, in the controller: the order of the steps and what stops it. The field must not change
// before the merge is complete, a value that appeared since the preview stops the conversion with the new
// preview, and nothing is rewritten when the person confirmed another list.

import { ConflictException } from '@nestjs/common';
import { DataLayerFeaturesController } from './features.controller.js';
import type { AuthUser } from '../auth/auth-sync.service.js';

const ITEM = '00000000-0000-4000-8000-0000000000aa';
const LAYER = 'trees';
const user = { id: 'u1', orgId: 'org-1', username: 'owner' } as AuthUser;

type Row = { key: Record<string, string | null>; values: Record<string, number> };
const groups = (o: Record<string, number>): Row[] => Object.entries(o).map(([k, n]) => ({ key: { species: k }, values: { n } }));

function make(counts: Array<Record<string, number>>, rewrite: () => Promise<{ rewritten: number }>) {
  const item = {
    id: ITEM,
    type: 'data_layer',
    title: 'Trees',
    ownerId: user.id,
    orgId: 'org-1',
    access: 'private',
    data: { version: 3, layers: [{ id: LAYER, label: 'Trees', geometryType: 'point', fields: [{ name: 'species', type: 'string', label: 'Species', nullable: true }] }] },
    shares: [],
  };
  const order: string[] = [];
  const items = {
    get: jest.fn(async () => item),
    assertCanConfigure: jest.fn(async () => undefined),
    assertCanEditData: jest.fn(async () => undefined),
    assertLayerEditingEnabled: jest.fn(),
    update: jest.fn(async (..._a: unknown[]) => {
      order.push('update');
      return item;
    }),
  };
  const sharing = {
    geoLimitFor: jest.fn(async () => null),
    effectiveRowScope: jest.fn(() => 'all' as const),
    featureScopeFor: jest.fn(async () => ({ geoLimit: null, rowScope: 'all' as const, userId: user.id })),
  };
  let n = 0;
  const v3 = {
    aggregateFeatures: jest.fn(async () => ({ groups: groups(counts[Math.min(n++, counts.length - 1)]!), truncated: false })),
    rewriteFieldText: jest.fn(async () => {
      order.push('rewrite');
      return rewrite();
    }),
  };
  const C = DataLayerFeaturesController as unknown as new (...a: unknown[]) => DataLayerFeaturesController;
  const controller = new C(items, sharing, v3, {}, {}, {}, {});
  return { controller, items, v3, order };
}

const start = { Oak: 5, oak: 2, Pine: 3 };

describe('DataLayerFeaturesController convert-to-pick-list', () => {
  it('rewrites first, counts again, and only then changes the field', async () => {
    const { controller, items, order } = make([start, { Oak: 7, Pine: 3 }], async () => ({ rewritten: 2 }));
    const res = await controller.convertToPickList(user, ITEM, LAYER, { field: 'species', merge: true, expectedEntries: ['Oak', 'Pine'] });
    expect(res).toMatchObject({ entries: 2, merged: 2 });
    expect(order).toEqual(['rewrite', 'update']);
    const data = (items.update.mock.calls[0]![2] as { data: { layers: Array<{ fields: Array<{ domain: unknown }> }> } }).data;
    expect(data.layers[0]!.fields[0]!.domain).toEqual({
      type: 'coded-value',
      fromValues: true,
      values: [{ code: 'Oak', label: 'Oak' }, { code: 'Pine', label: 'Pine' }],
    });
  });

  it('a failure halfway through the merge leaves the field alone', async () => {
    const { controller, items } = make([start], async () => {
      throw new Error('simulated stop');
    });
    await expect(controller.convertToPickList(user, ITEM, LAYER, { field: 'species', merge: true })).rejects.toThrow(/simulated stop/);
    expect(items.update).not.toHaveBeenCalled();
  });

  it('a value that appears after the rewrite stops the conversion and returns the new preview', async () => {
    const { controller, items } = make([start, { Oak: 7, Pine: 3, Elm: 1 }], async () => ({ rewritten: 2 }));
    const err = await controller.convertToPickList(user, ITEM, LAYER, { field: 'species', merge: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    const body = (err as ConflictException).getResponse() as { code: string; merged: number; preview: { groups: Array<{ value: string }> } };
    expect(body.code).toBe('values-changed');
    expect(body.merged).toBe(2);
    expect(body.preview.groups.map((g) => g.value)).toEqual(['Elm', 'Oak', 'Pine']);
    expect(items.update).not.toHaveBeenCalled();
  });

  it('a value that appears right after the preview, without merging, is not added silently', async () => {
    const { controller, items, v3 } = make([start, { ...start, Elm: 1 }], async () => ({ rewritten: 0 }));
    await expect(controller.convertToPickList(user, ITEM, LAYER, { field: 'species' })).rejects.toBeInstanceOf(ConflictException);
    expect(items.update).not.toHaveBeenCalled();
    expect(v3.rewriteFieldText).not.toHaveBeenCalled();
  });

  it('when the person confirmed another list, nothing is rewritten', async () => {
    const { controller, items, v3 } = make([{ ...start, Elm: 1 }], async () => ({ rewritten: 0 }));
    const err = await controller
      .convertToPickList(user, ITEM, LAYER, { field: 'species', merge: true, expectedEntries: ['Oak', 'Pine'] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(v3.rewriteFieldText).not.toHaveBeenCalled();
    expect(items.update).not.toHaveBeenCalled();
  });
});
