// SPDX-License-Identifier: AGPL-3.0-or-later
import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { AuthUser } from '../auth/auth-sync.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { SharingService } from './sharing.service.js';
import { ItemsService } from './items.service.js';

const LAYER = '00000000-0000-4000-8000-0000000000a1';
const MAP_A = '00000000-0000-4000-8000-0000000000b1';
const MAP_B = '00000000-0000-4000-8000-0000000000b2';
const MAP_C = '00000000-0000-4000-8000-0000000000b3';
const FORM = '00000000-0000-4000-8000-0000000000f1';

const user = {
  id: 'user-1',
  orgId: 'org-1',
  orgSlug: 'org-1',
  username: 'ana',
  email: 'ana@example.com',
  orgRole: 'contributor',
  groupIds: [],
  capabilities: new Set(['can_publish_items']),
} as unknown as AuthUser;

const mapData = (field = 'status') => ({
  layers: [
    {
      id: 'a',
      source: { kind: 'data-layer', itemId: LAYER, layerKey: 'L1' },
      renderer: { kind: 'unique-values', field, categories: [] },
    },
  ],
});
const row = (id: string, type: string, data: unknown, at = '2026-12-01T00:00:00.000Z') => ({
  id,
  type,
  title: `T-${id.slice(-2)}`,
  data,
  updatedAt: new Date(at),
});
const args = { itemId: LAYER, layerId: 'L1', from: 'status', to: 'condition', onlyLayer: false };

function make(rows: unknown[], visible: string[], fresh?: unknown) {
  const prisma = {
    item: {
      findMany: jest
        .fn()
        .mockResolvedValueOnce(rows)
        .mockResolvedValueOnce(visible.map((id) => ({ id }))),
      findFirst: jest.fn(async () => fresh ?? null),
    },
  };
  const sharing = new SharingService(prisma as never, new PolicyService());
  jest.spyOn(sharing, 'visibleWhere').mockReturnValue({} as never);
  const svc = new ItemsService(prisma as never, sharing, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
  const update = jest.spyOn(svc, 'update');
  return { svc, update, prisma };
}

describe('renameFieldInReferences', () => {
  it('counts items the caller cannot see and names none of them', async () => {
    const { svc, update } = make([row(MAP_A, 'map', mapData()), row(MAP_B, 'map', mapData())], [MAP_A]);
    update.mockResolvedValue({} as never);
    const out = await svc.renameFieldInReferences(user, args);
    expect(out.updated.map((u) => u.id)).toEqual([MAP_A]);
    expect(out.hidden).toBe(1);
    expect(JSON.stringify(out)).not.toContain(MAP_B);
  });

  it('saves only if the item is unchanged since it was read, and with a snapshot note', async () => {
    const { svc, update } = make([row(MAP_A, 'map', mapData())], [MAP_A]);
    update.mockResolvedValue({} as never);
    await svc.renameFieldInReferences(user, args);
    const [, id, input, opts] = update.mock.calls[0]!;
    expect(id).toBe(MAP_A);
    expect((input as { expectedUpdatedAt: string }).expectedUpdatedAt).toBe('2026-12-01T00:00:00.000Z');
    expect((opts as { snapshotNote: string }).snapshotNote).toMatch(/renamed/);
  });

  it('re-reads once after a conflict, then saves the fresh copy', async () => {
    const fresh = row(MAP_A, 'map', mapData(), '2026-12-02T00:00:00.000Z');
    const { svc, update } = make([row(MAP_A, 'map', mapData())], [MAP_A], fresh);
    update.mockRejectedValueOnce(new ConflictException('changed')).mockResolvedValueOnce({} as never);
    const out = await svc.renameFieldInReferences(user, args);
    expect(out.updated).toHaveLength(1);
    expect((update.mock.calls[1]![2] as { expectedUpdatedAt: string }).expectedUpdatedAt).toBe('2026-12-02T00:00:00.000Z');
  });

  it('skips with a reason when it keeps changing or cannot be edited', async () => {
    const fresh = row(MAP_A, 'map', mapData());
    const { svc, update } = make(
      [row(MAP_A, 'map', mapData()), row(MAP_C, 'map', mapData())],
      [MAP_A, MAP_C],
      fresh,
    );
    update
      .mockRejectedValueOnce(new ConflictException('x'))
      .mockRejectedValueOnce(new ConflictException('x'))
      .mockRejectedValueOnce(new ForbiddenException('no'));
    const out = await svc.renameFieldInReferences(user, args);
    expect(out.updated).toEqual([]);
    expect(out.skipped.map((s) => s.reason)).toEqual([
      'It changed while the field was being renamed.',
      'You cannot edit it.',
    ]);
  });

  it('lists a tool that still seems to use the old name for review', async () => {
    const tool = row(FORM, 'tool', { steps: [{ itemId: LAYER, field: 'status' }] });
    const { svc, update } = make([tool], [FORM]);
    const out = await svc.renameFieldInReferences(user, args);
    expect(out.review.map((r) => r.id)).toEqual([FORM]);
    expect(update).not.toHaveBeenCalled();
  });

  it('carries the rename on to what reads a derived layer that passes the field through', async () => {
    const D1 = '00000000-0000-4000-8000-0000000000d1';
    const derived = row(D1, 'derived_layer', {
      version: 1,
      source: { kind: 'data_layer', itemId: LAYER, layerKey: 'L1' },
      pipeline: [{ tool: 'top-n', params: { field: 'status', n: 2, direction: 'asc' } }],
    });
    const onDerived = row(MAP_A, 'map', {
      layers: [
        {
          id: 'a',
          source: { kind: 'data-layer', itemId: D1 },
          renderer: { kind: 'unique-values', field: 'status', categories: [] },
        },
      ],
    });
    const prisma = {
      item: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([derived, onDerived])
          .mockResolvedValueOnce([{ id: D1 }])
          .mockResolvedValueOnce([{ id: MAP_A }]),
        findFirst: jest.fn(async () => null),
      },
    };
    const sharing = new SharingService(prisma as never, new PolicyService());
    jest.spyOn(sharing, 'visibleWhere').mockReturnValue({} as never);
    const svc = new ItemsService(prisma as never, sharing, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const update = jest.spyOn(svc, 'update').mockResolvedValue({} as never);
    const out = await svc.renameFieldInReferences(user, args);
    expect(out.updated.map((u) => u.id)).toEqual([D1, MAP_A]);
    expect(((update.mock.calls[1]![2] as any).data.layers[0].renderer.field)).toBe('condition');
  });

  it('saves a derived layer that does not name the field before the one chained on it', async () => {
    const D = '00000000-0000-4000-8000-0000000000d1';
    const D2 = '00000000-0000-4000-8000-0000000000d2';
    const first = row(D, 'derived_layer', {
      version: 1,
      source: { kind: 'data_layer', itemId: LAYER, layerKey: 'L1' },
      pipeline: [{ tool: 'centroid', params: {} }],
    });
    const second = row(D2, 'derived_layer', {
      version: 1,
      source: { kind: 'derived_layer', itemId: D },
      pipeline: [{ tool: 'filter', params: { expression: '{{status}} == 1' } }],
    });
    const prisma = {
      item: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce([second, first])
          .mockResolvedValueOnce([{ id: D }])
          .mockResolvedValueOnce([{ id: D2 }]),
        findFirst: jest.fn(async () => null),
      },
    };
    const sharing = new SharingService(prisma as never, new PolicyService());
    jest.spyOn(sharing, 'visibleWhere').mockReturnValue({} as never);
    const svc = new ItemsService(prisma as never, sharing, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const update = jest.spyOn(svc, 'update').mockResolvedValue({} as never);
    const out = await svc.renameFieldInReferences(user, args);
    expect(update.mock.calls.map((c) => c[1])).toEqual([D, D2]);
    expect(out.updated.find((u) => u.id === D)!.changes).toEqual(['output refreshed']);
    expect(((update.mock.calls[1]![2] as any).data.pipeline[0].params.expression)).toBe('{{condition}} == 1');
  });

  it('lists a derived layer it cannot save once, with a reason that says to re-save it', async () => {
    const D = '00000000-0000-4000-8000-0000000000d1';
    const first = row(D, 'derived_layer', {
      version: 1,
      source: { kind: 'data_layer', itemId: LAYER, layerKey: 'L1' },
      pipeline: [{ tool: 'centroid', params: {} }],
    });
    const { svc, update } = make([first], [D]);
    update.mockRejectedValue(new ForbiddenException('no'));
    const out = await svc.renameFieldInReferences(user, args);
    expect(out.skipped).toHaveLength(1);
    expect(out.skipped[0]!.reason).toMatch(/owner should open and save/);
  });
});
