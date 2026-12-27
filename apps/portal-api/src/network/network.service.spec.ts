// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';

jest.mock('../data-layer/layer-access.js', () => ({
  resolveV3LayerAccess: jest.fn(),
}));
import { resolveV3LayerAccess } from '../data-layer/layer-access.js';
import { resetTenancyModeForTests } from '../common/tenancy.js';
import { NetworkService, etagMatches, packageLine } from './network.service.js';

const access = resolveV3LayerAccess as unknown as jest.Mock;
const user = { id: 'u1', orgId: 'o1' } as unknown as AuthUser;

const LON0 = -80.49;
const LAT0 = 43.45;
const at = (dx: number, dy: number): [number, number] => [LON0 + dx / (111320 * Math.cos((LAT0 * Math.PI) / 180)), LAT0 + dy / 111320];
const lineFeature = (id: string, ...pts: [number, number][]) => ({ id, geometry: { type: 'LineString', coordinates: pts.map(([x, y]) => at(x, y)) }, properties: { asset: `A-${id}` } });
const pointFeature = (id: string, x: number, y: number) => ({ id, geometry: { type: 'Point', coordinates: at(x, y) }, properties: { asset: `A-${id}` } });

function setup(over: { data?: unknown; canEdit?: boolean; syncVersion?: number; customers?: unknown[] } = {}) {
  const state = {
    data: (over.data ?? {
      version: 1,
      kind: 'water',
      pipes: { itemId: 'pipes-item', layerKey: 'main' },
      valves: { itemId: 'valves-item', layerKey: 'main' },
      links: [],
      dismissed: [],
    }) as unknown,
    updatedAt: new Date('2026-12-19T10:00:00Z'),
    syncVersion: over.syncVersion ?? 1,
  };
  const layers: Record<string, unknown[]> = {
    'pipes-item': [lineFeature('p1', [0, 0], [100, 0]), lineFeature('p2', [100, 0], [200, 0]), lineFeature('p3', [200, 0], [300, 0])],
    'valves-item': [pointFeature('v1', 100, 0), pointFeature('v2', 200, 0)],
    'cust-item': over.customers ?? [],
  };
  let reads = 0;
  const items = {
    get: jest.fn(async () => ({ id: 'n1', type: 'network', data: state.data, updatedAt: state.updatedAt, shares: [] })),
    update: jest.fn(async (_u: unknown, _id: string, input: { data: unknown; expectedUpdatedAt: string }) => {
      if (input.expectedUpdatedAt !== state.updatedAt.toISOString()) throw new ConflictException('changed');
      state.data = input.data;
      state.updatedAt = new Date(state.updatedAt.getTime() + 1000);
    }),
  };
  const sharing = { canConfigure: jest.fn(() => over.canEdit ?? true) };
  const features = {
    readLayerSyncVersion: jest.fn(async () => state.syncVersion),
    iterateFeatures: jest.fn(async function* (itemId: string) {
      reads += 1;
      yield layers[itemId] ?? [];
    }),
  };
  const tables = { countLiveEntities: jest.fn(async (itemId: string) => (layers[itemId] ?? []).length) };
  access.mockResolvedValue({ geoLimit: null, rowScope: 'all' });
  const svc = new NetworkService(items as never, sharing as never, features as never, tables as never);
  return { svc, items, sharing, features, state, reads: () => reads };
}

describe('NetworkService', () => {
  beforeEach(() => access.mockReset());

  it('adds the customers on the shut-off and what they use', async () => {
    const t = setup({
      data: {
        version: 1,
        kind: 'water',
        pipes: { itemId: 'pipes-item', layerKey: 'main' },
        valves: { itemId: 'valves-item', layerKey: 'main' },
        customers: { itemId: 'cust-item', layerKey: 'main' },
        customerSumFields: ['use'],
        links: [],
        dismissed: [],
      },
      customers: [
        { id: 'c1', geometry: { type: 'Point', coordinates: at(150, 5) }, properties: { use: 7 } },
        { id: 'c2', geometry: { type: 'Point', coordinates: at(250, 5) }, properties: { use: 3 } },
      ],
    });
    const a = await t.svc.trace(user, 'n1', { kind: 'isolate', at: { pipeId: 'p2', position: 50 } });
    expect(a.customers?.count).toBe(1);
    expect(a.customers?.sums).toEqual({ use: 7 });
    expect(a.notes.customers).toBe('included');
  });

  it('traces a shut-off and answers from the cache the second time', async () => {
    const t = setup();
    const a = await t.svc.trace(user, 'n1', { kind: 'isolate', at: { pipeId: 'p2', position: 50 } });
    expect(a.valvesToClose.map((v) => v.id)).toEqual(['v1', 'v2']);
    expect(a.notes.customers).toBe('not included');
    const readsAfterFirst = t.reads();
    await t.svc.trace(user, 'n1', { kind: 'connected', at: { pipeId: 'p1' } });
    expect(t.reads()).toBe(readsAfterFirst);
  });

  it('rebuilds when a layer changes', async () => {
    const t = setup();
    await t.svc.trace(user, 'n1', { kind: 'connected', at: { pipeId: 'p1' } });
    const first = t.reads();
    t.state.syncVersion = 2;
    await t.svc.trace(user, 'n1', { kind: 'connected', at: { pipeId: 'p1' } });
    expect(t.reads()).toBeGreaterThan(first);
  });

  it('refuses a reader who sees only part of a layer', async () => {
    const t = setup();
    access.mockResolvedValue({ geoLimit: { type: 'Polygon', coordinates: [] }, rowScope: 'all' });
    await expect(t.svc.trace(user, 'n1', { kind: 'connected', at: { pipeId: 'p1' } })).rejects.toThrow(ForbiddenException);
    access.mockResolvedValue({ geoLimit: null, rowScope: 'own' });
    await expect(t.svc.check(user, 'n1')).rejects.toThrow(/only part of/);
  });

  it('explains a layer the caller cannot open', async () => {
    const t = setup();
    access.mockRejectedValue(new NotFoundException('Item not found'));
    await expect(t.svc.check(user, 'n1')).rejects.toThrow(/do not have access to the pipes layer/);
  });

  it('answers plainly for water up and downstream and for a click far from pipes', async () => {
    const t = setup();
    await expect(t.svc.trace(user, 'n1', { kind: 'downstream', at: { pipeId: 'p1' } })).rejects.toThrow(UnprocessableEntityException);
    const [lon, lat] = at(150, 900);
    await expect(t.svc.trace(user, 'n1', { kind: 'isolate', at: { point: { lon, lat } } })).rejects.toThrow(/no pipe near/);
  });

  it('is not found when the item is not a network', async () => {
    const t = setup();
    t.items.get.mockResolvedValueOnce({ id: 'n1', type: 'map', data: {}, updatedAt: new Date(), shares: [] } as never);
    await expect(t.svc.check(user, 'n1')).rejects.toThrow(NotFoundException);
  });

  describe('labels', () => {
    it('names the pipes and valves in an answer from the label fields, only for ids it mentions', async () => {
      const t = setup({
        data: {
          version: 1,
          kind: 'water',
          pipes: { itemId: 'pipes-item', layerKey: 'main' },
          valves: { itemId: 'valves-item', layerKey: 'main' },
          pipeLabelField: 'asset',
          valveLabelField: 'asset',
          links: [],
          dismissed: [],
        },
      });
      const out = await t.svc.trace(user, 'n1', { kind: 'isolate', at: { pipeId: 'p2', position: 50 } });
      expect(out.labels.valves).toEqual({ v1: 'A-v1', v2: 'A-v2' });
      expect(out.labels.pipes).toEqual({ p2: 'A-p2' });
    });
  });

  describe('memory on a shared server', () => {
    const limits = (svc: unknown) => svc as { cacheBudget: number; maxBuilds: number };
    const touch = (t: ReturnType<typeof setup>, id: string) => t.svc.trace(user, id, { kind: 'connected', at: { pipeId: 'p1' } });

    it('builds a cold network once however many traces arrive together', async () => {
      const t = setup();
      await Promise.all([touch(t, 'n1'), touch(t, 'n1'), touch(t, 'n1')]);
      // One read of the pipes layer and one of the valves layer.
      expect(t.reads()).toBe(2);
    });

    it('tells the caller to try again when too many builds are running', async () => {
      const t = setup();
      limits(t.svc).maxBuilds = 1;
      const first = touch(t, 'n1');
      await expect(touch(t, 'n2')).rejects.toThrow(ServiceUnavailableException);
      await first;
      // The slot is free again once the build is done.
      await expect(touch(t, 'n2')).resolves.toBeDefined();
    });

    it('on a server with several organizations, holds one organization to half the builds', async () => {
      process.env.GRATIS_TENANCY = 'multi';
      resetTenancyModeForTests();
      try {
        const t = setup();
        const other = { ...(user as object), id: 'u-other', orgId: 'org-other' } as never;
        const first = touch(t, 'n1');
        await expect(touch(t, 'n2')).rejects.toThrow(ServiceUnavailableException);
        await expect(t.svc.trace(other, 'n2', { kind: 'connected', at: { pipeId: 'p1' } })).resolves.toBeDefined();
        await first;
      } finally {
        delete process.env.GRATIS_TENANCY;
        resetTenancyModeForTests();
      }
    });

    it('keeps the cache within its budget by dropping the least recently used build', async () => {
      const t = setup();
      limits(t.svc).cacheBudget = 7; // one build here weighs 5
      await touch(t, 'n1');
      await touch(t, 'n2');
      const afterTwo = t.reads();
      await touch(t, 'n2');
      expect(t.reads()).toBe(afterTwo); // n2 is still cached
      await touch(t, 'n1');
      expect(t.reads()).toBeGreaterThan(afterTwo); // n1 was dropped to fit n2
    });

    it('answers for a network too big to keep without keeping it', async () => {
      const t = setup();
      limits(t.svc).cacheBudget = 4;
      await touch(t, 'n1');
      const first = t.reads();
      await touch(t, 'n1');
      expect(t.reads()).toBeGreaterThan(first);
    });

    it('does not share a build between orgs', async () => {
      const t = setup();
      await touch(t, 'n1');
      const first = t.reads();
      await t.svc.trace({ ...user, orgId: 'o2' } as unknown as AuthUser, 'n1', { kind: 'connected', at: { pipeId: 'p1' } });
      expect(t.reads()).toBeGreaterThan(first);
    });
  });

  describe('EPANET export', () => {
    it('writes an input file from the layers and keeps only the diameter and roughness fields', async () => {
      const t = setup({
        data: {
          version: 1,
          kind: 'water',
          pipes: { itemId: 'pipes-item', layerKey: 'main' },
          diameterField: 'dia',
          links: [],
          dismissed: [],
        },
      });
      const out = await t.svc.exportEpanet(user, 'n1');
      expect(out.inp).toContain('[PIPES]');
      expect(out.report.pipes).toBe(3);
      expect(out.report.pipesWithDefaultDiameter).toBe(3);
    });

    it('refuses a sewer network in plain words', async () => {
      const t = setup({
        data: { version: 1, kind: 'gravity', pipes: { itemId: 'pipes-item', layerKey: 'main' }, links: [], dismissed: [] },
      });
      await expect(t.svc.exportEpanet(user, 'n1')).rejects.toThrow(/water pipes only/);
    });
  });

  describe('packageLine', () => {
    it('escapes the separators some readers treat as line breaks, and parses back to the same value', () => {
      const value = { layer: 'pipes', features: [{ id: 'p1', properties: { n: 'a\u2028b\u2029c\u0085d' } }] };
      const line = packageLine(value);
      expect(line).not.toMatch(/[\u2028\u2029\u0085\n]/);
      expect(line).toContain('\\u2028');
      expect(JSON.parse(line)).toEqual(value);
    });
  });

  describe('phone package', () => {
    async function readAll(t: ReturnType<typeof setup>, max = 1000, inm?: string) {
      const out = await t.svc.phoneStream(user, 'n1', max, inm);
      if (out.notModified) return { out, lines: [] as Record<string, any>[] };
      const lines: Record<string, any>[] = [];
      for await (const l of out.lines) lines.push(JSON.parse(l));
      return { out, lines };
    }

    it('streams the settings, then pages of features, then an end line', async () => {
      const t = setup();
      const { lines } = await readAll(t);
      expect(lines[0]?.header.config.kind).toBe('water');
      expect(lines[0]?.header.valvesLayer).toEqual({ itemId: expect.any(String), layerKey: expect.any(String) });
      const pipes = lines.find((l) => l.layer === 'pipes');
      expect(pipes?.features.map((f: { id: string }) => f.id)).toEqual(['p1', 'p2', 'p3']);
      expect(pipes?.features[0].properties).toEqual({});
      expect(lines.find((l) => l.layer === 'valves')?.features).toHaveLength(2);
      expect(lines[lines.length - 1]).toEqual({ end: { features: 5 } });
    });

    it('stops with a tooLarge line over the phone cap', async () => {
      const t = setup();
      const { lines } = await readAll(t, 4);
      expect(lines[lines.length - 1]).toEqual({ tooLarge: { limit: 4 } });
      expect(lines.some((l) => l.end)).toBe(false);
    });

    it('tells the phone the counts first and refuses a too-big network before reading any feature', async () => {
      const t = setup();
      const { lines } = await readAll(t, 4);
      expect(lines[0]?.header.counts).toEqual({ pipes: 3, valves: 2 });
      expect(lines).toHaveLength(2);
      expect(lines[1]).toEqual({ tooLarge: { limit: 4 } });
      expect(t.reads()).toBe(0);
    });

    it('answers not modified for the same version and frees the slot', async () => {
      const t = setup();
      const first = await t.svc.phoneStream(user, 'n1', 1000);
      first.release?.();
      const again = await t.svc.phoneStream(user, 'n1', 1000, first.etag);
      expect(again.notModified).toBe(true);
    });

    it('does not take a build slot, so open downloads never block a trace', async () => {
      const t = setup();
      const a = await t.svc.phoneStream(user, 'n1', 1000);
      const b = await t.svc.phoneStream(user, 'n1', 1000);
      expect(a.notModified || b.notModified).toBe(false);
      const traced = await t.svc.trace(user, 'n1', { kind: 'connected', at: { pipeId: 'p1' } });
      expect(traced.pipeIds.length).toBeGreaterThan(0);
      if (!a.notModified) a.release();
      if (!b.notModified) b.release();
    });

    it('refuses a reader who sees only part of a layer', async () => {
      const t = setup();
      access.mockResolvedValue({ geoLimit: null, rowScope: 'own' });
      await expect(t.svc.phoneStream(user, 'n1', 1000)).rejects.toThrow(/only part of/);
    });
  });

  describe('joins and dismissals', () => {
    it('stores a join with its own id and the place it was made, never touching the pipe layers', async () => {
      const t = setup();
      const link = await t.svc.addLink(user, 'n1', { from: { pipeId: 'p1', end: 1 }, to: { pipeId: 'p3', end: 0 } });
      expect(link.id).toMatch(/[0-9a-f-]{36}/);
      expect(link.from.at.lon).toBeCloseTo(at(100, 0)[0], 6);
      const saved = t.state.data as { links: { id: string }[] };
      expect(saved.links.map((l) => l.id)).toEqual([link.id]);
      expect(t.features.iterateFeatures.mock.calls.every((c) => typeof c[0] === 'string')).toBe(true);
    });

    it('needs edit permission and two different pipes that are in the network', async () => {
      const t = setup({ canEdit: false });
      await expect(t.svc.addLink(user, 'n1', { from: { pipeId: 'p1', end: 1 }, to: { pipeId: 'p3', end: 0 } })).rejects.toThrow(ForbiddenException);
      const u = setup();
      await expect(u.svc.addLink(user, 'n1', { from: { pipeId: 'p1', end: 1 }, to: { pipeId: 'p1', end: 0 } })).rejects.toThrow(/two different pipes/);
      await expect(u.svc.addLink(user, 'n1', { from: { pipeId: 'p1', end: 1 }, to: { pipeId: 'zz', end: 0 } })).rejects.toThrow(/not in this network/);
    });

    it('removes a join by id', async () => {
      const t = setup();
      const link = await t.svc.addLink(user, 'n1', { from: { pipeId: 'p1', end: 1 }, to: { pipeId: 'p3', end: 0 } });
      await t.svc.removeLink(user, 'n1', link.id);
      expect((t.state.data as { links: unknown[] }).links).toEqual([]);
      await expect(t.svc.removeLink(user, 'n1', link.id)).rejects.toThrow(NotFoundException);
    });

    it('retries when someone else saved in between', async () => {
      const t = setup();
      let first = true;
      const real = t.items.update.getMockImplementation() as (...a: unknown[]) => Promise<void>;
      t.items.update.mockImplementation(async (...a: unknown[]) => {
        if (first) {
          first = false;
          t.state.updatedAt = new Date(t.state.updatedAt.getTime() + 5);
        }
        return real(...a);
      });
      await t.svc.setDismissed(user, 'n1', 'end:p1:0', true);
      expect((t.state.data as { dismissed: string[] }).dismissed).toEqual(['end:p1:0']);
    });

    it('dismisses and restores a finding, and the checker honours it', async () => {
      const t = setup({
        data: { version: 1, kind: 'water', pipes: { itemId: 'pipes-item', layerKey: 'main' }, links: [], dismissed: [] },
      });
      const before = await t.svc.check(user, 'n1');
      const loose = before.findings.find((f) => f.kind === 'looseEnd');
      expect(loose).toBeDefined();
      await t.svc.setDismissed(user, 'n1', (loose as { key: string }).key, true);
      const after = await t.svc.check(user, 'n1');
      expect(after.findings.some((f) => f.key === (loose as { key: string }).key)).toBe(false);
      await t.svc.setDismissed(user, 'n1', (loose as { key: string }).key, false);
      expect((await t.svc.check(user, 'n1')).findings.some((f) => f.key === (loose as { key: string }).key)).toBe(true);
    });

    it('refuses a key that is not a finding key', async () => {
      const t = setup();
      await expect(t.svc.setDismissed(user, 'n1', 'not a key', true)).rejects.toThrow(/not a finding key/);
    });
  });
});

describe('etagMatches', () => {
  it('matches the same tag, a weak copy, a compressed copy and a list, but not another tag', () => {
    expect(etagMatches('"abc"', '"abc"')).toBe(true);
    expect(etagMatches('W/"abc"', '"abc"')).toBe(true);
    expect(etagMatches('"abc-gzip"', '"abc"')).toBe(true);
    expect(etagMatches('"x", W/"abc-zstd"', '"abc"')).toBe(true);
    expect(etagMatches('"abd"', '"abc"')).toBe(false);
    expect(etagMatches(undefined, '"abc"')).toBe(false);
  });
});
