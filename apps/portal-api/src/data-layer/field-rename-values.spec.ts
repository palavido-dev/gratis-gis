// SPDX-License-Identifier: AGPL-3.0-or-later
import { DataLayerFeaturesService } from './features.service.js';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function feature(n: number, props: Record<string, unknown>) {
  return {
    type: 'Feature',
    id: uuid(n),
    geometry: null,
    properties: { _observation_id: `obs-${n}`, ...props },
  };
}

function build(pages: unknown[][], opts: { conflictOnce?: string[] } = {}) {
  const written: Array<{ globalId: string; properties: Record<string, unknown> }> = [];
  const conflictOnce = new Set(opts.conflictOnce ?? []);
  const dataLayer = {
    async *iterateFeatures() {
      for (const p of pages) yield p;
    },
    async listFeatures(args: { entityIds: string[] }) {
      return {
        type: 'FeatureCollection',
        features: pages.flat().filter((f) => args.entityIds.includes((f as { id: string }).id)),
      };
    },
    async commitLayerSync(_i: string, _l: string, fn: (c: { tx: unknown; source: unknown }) => Promise<unknown>) {
      return fn({ tx: {}, source: {} });
    },
    async writeFeaturesUpdate(rows: Array<{ globalId: string; properties: Record<string, unknown> }>) {
      const applied: string[] = [];
      const conflicts: Array<{ globalId: string; headObservationId: null }> = [];
      for (const r of rows) {
        if (conflictOnce.has(r.globalId)) {
          conflictOnce.delete(r.globalId);
          conflicts.push({ globalId: r.globalId, headObservationId: null });
        } else {
          applied.push(r.globalId);
          written.push({ globalId: r.globalId, properties: r.properties });
        }
      }
      return { applied, conflicts };
    },
  };
  const svc = Object.create(DataLayerFeaturesService.prototype) as DataLayerFeaturesService;
  Object.assign(svc, {
    dataLayer,
    prisma: { $queryRaw: async () => [] },
    cacheRefresh: { notifySourceWrite: async () => undefined },
  });
  return { svc, written };
}

const user = { id: 'u', username: 'u' } as never;

describe('renameFieldValues', () => {
  it('walks every page with no row limit and moves only rows that hold the old name', async () => {
    const pages = [
      [feature(1, { old: 'a', keep: 1 }), feature(2, { keep: 2 })],
      [feature(3, { old: 'c' })],
    ];
    const { svc, written } = build(pages);
    const out = await svc.renameFieldValues({ itemId: uuid(99), layerId: 'L', from: 'old', to: 'new', user });
    expect(out.rewritten).toBe(2);
    expect(written.map((w) => w.globalId)).toEqual([uuid(1), uuid(3)]);
    expect(written[0]!.properties).toEqual({ keep: 1, new: 'a' });
  });

  it('reads a row again when it changed during the walk', async () => {
    const { svc, written } = build([[feature(1, { old: 'a' }), feature(2, { old: 'b' })]], {
      conflictOnce: [uuid(2)],
    });
    const out = await svc.renameFieldValues({ itemId: uuid(99), layerId: 'L', from: 'old', to: 'new', user });
    expect(out.rewritten).toBe(2);
    expect(written.map((w) => w.globalId).sort()).toEqual([uuid(1), uuid(2)]);
  });

  it('does nothing for a layer that never held the name', async () => {
    const { svc, written } = build([[feature(1, { other: 1 })]]);
    const out = await svc.renameFieldValues({ itemId: uuid(99), layerId: 'L', from: 'old', to: 'new', user });
    expect(out.rewritten).toBe(0);
    expect(written).toEqual([]);
  });
});
