// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { MapBookJobsService } from './map-book-jobs.service.js';
import { fileStem, MapBooksController } from './map-books.controller.js';

// The preview limit (250 ms of real time) trips on a slow CI runner and gave a
// random "too much to preview" (#2511). These tests run the planner with a
// generous limit instead; the limit itself is still proved below, with a limit
// of -1 (which always runs out) and by checking what the controller passes.
const mockPlanLimits: number[] = [];
let mockForceLimit: number | null = null;
jest.mock('./map-book-request.js', () => {
  const actual = jest.requireActual('./map-book-request.js');
  return {
    ...actual,
    planMapBook: (req: unknown, max: unknown, ms: number) => {
      mockPlanLimits.push(ms);
      return actual.planMapBook(req, max, mockForceLimit ?? (ms === 250 ? 60_000 : ms));
    },
  };
});

const MAP = '11111111-1111-4111-8111-111111111111';
const LAYER = '22222222-2222-4222-8222-222222222222';
const JOB = '33333333-3333-4333-8333-333333333333';

const user = { id: 'u1', orgId: 'o1', orgRole: 'contributor' } as unknown as AuthUser;
const admin = { id: 'u2', orgId: 'o1', orgRole: 'admin' } as unknown as AuthUser;

const body = {
  title: 'Sampling sites',
  mapId: MAP,
  scaleUnits: 400,
  source: {
    kind: 'area',
    polygons: [
      [
        [
          [-78.5, 38.04],
          [-78.44, 38.04],
          [-78.44, 38.01],
          [-78.5, 38.01],
          [-78.5, 38.04],
        ],
      ],
    ],
  },
};

function row(extra: Record<string, unknown> = {}) {
  return {
    id: JOB,
    orgId: 'o1',
    userId: 'u1',
    state: 'queued',
    title: 'Sampling sites',
    mapId: MAP,
    params: { scaleLabel: '1:4,800' },
    pages: [],
    pageCount: 4,
    total: 6,
    processed: 0,
    warnings: {},
    storageKey: null,
    pendingKey: null,
    sizeBytes: null,
    error: null,
    createdAt: new Date('2026-12-12T00:00:00Z'),
    startedAt: null,
    finishedAt: null,
    heartbeatAt: null,
    expiresAt: null,
    ...extra,
  };
}

function make(
  opts: {
    active?: boolean;
    holder?: string;
    recent?: number;
    itemType?: string;
    job?: Record<string, unknown> | null;
    deleteOk?: boolean;
    basemap?: string;
    center?: [number, number];
    listed?: unknown[];
    layers?: unknown[];
    readableLayers?: string[];
  } = {},
) {
  const jobs = {
    activeHolder: jest.fn(async () =>
      opts.active ? { userId: opts.holder ?? 'u1', name: 'Pat Lee' } : null,
    ),
    startedLastHour: jest.fn(async () => opts.recent ?? 0),
    enqueue: jest.fn(async () => row()),
    toWire: MapBookJobsService.prototype.toWire,
    getForUser: jest.fn(async () => (opts.job === null ? null : row(opts.job ?? {}))),
    listForUser: jest.fn(async () => [row()]),
    requestCancel: jest.fn(async () => row({ state: 'cancelled' })),
    delete: jest.fn(async () => undefined),
  };
  const items = {
    get: jest.fn(async (_u: unknown, id: string) =>
      id === 'bm-osm'
        ? { type: 'basemap', data: { tileUrl: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png' } }
        : {
            type: opts.itemType ?? 'map',
            data: {
              basemap: opts.basemap ?? '',
              center: opts.center ?? [0, 0],
              layers: opts.layers ?? [],
            },
          },
    ),
    list: jest.fn(async () => opts.listed ?? []),
    // The map as the caller may read it; the default reads everything.
    filterMapForViewer: jest.fn(async (_u: unknown, data: unknown) =>
      opts.readableLayers
        ? {
            ...(data as object),
            layers: ((data as { layers?: Array<{ id: string }> }).layers ?? []).filter((l) =>
              opts.readableLayers!.includes(l.id),
            ),
          }
        : data,
    ),
  };
  const storage = {
    presignDownload: jest.fn(async () => 'https://files.example/book.pdf'),
    deleteObject: jest.fn(async () => opts.deleteOk ?? true),
  };
  const controller = new MapBooksController(
    jobs as never,
    items as never,
    storage as never,
    {} as never,
  );
  return { controller, jobs, items, storage };
}

describe('MapBooksController', () => {
  it('queues a book in the caller org with the plan', async () => {
    const { controller, jobs } = make();
    const out = await controller.create(user, body);
    expect(out.job.id).toBe(JOB);
    expect(out.job.scaleLabel).toBe('1:4,800');
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: 'o1',
        userId: 'u1',
        plan: expect.objectContaining({ pages: expect.any(Array) }),
      }),
    );
  });

  it('plans a book for the preview without storing anything', async () => {
    const { controller, jobs } = make();
    const out = await controller.plan(user, body);
    expect(out.pageCount).toBeGreaterThan(0);
    expect(out.scaleLabel).toBe('1 inch = 400 ft');
    expect(out.pages[0]).toMatchObject({ page: 1, id: expect.any(String) });
    expect(out.pages[0]!.ring.length).toBeGreaterThan(3);
    expect(jobs.enqueue).not.toHaveBeenCalled();
    await expect(controller.plan(user, { ...body, title: '' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('checks access to the map before planning, in plan and create', async () => {
    const { controller, items } = make();
    items.get.mockRejectedValueOnce(new NotFoundException());
    await expect(controller.plan(user, body)).rejects.toBeInstanceOf(NotFoundException);
    items.get.mockRejectedValueOnce(new NotFoundException());
    await expect(controller.create(user, body)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses a bad request before touching anything', async () => {
    const { controller, items, jobs } = make();
    await expect(controller.create(user, { ...body, title: '' })).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(items.get).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it('refuses an item that is not a map', async () => {
    const { controller, jobs } = make({ itemType: 'data_layer' });
    await expect(controller.create(user, body)).rejects.toBeInstanceOf(BadRequestException);
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it('refuses a map whose basemap does not allow bulk downloads', async () => {
    const { controller, jobs } = make({ basemap: 'bm-osm' });
    await expect(controller.create(user, body)).rejects.toThrow(/does not allow that/);
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it('keeps a 250 ms limit on the preview and answers 400 when it runs out', async () => {
    mockPlanLimits.length = 0;
    const { controller } = make();
    await controller.plan(user, body);
    expect(mockPlanLimits).toEqual([250]);
    // A limit that always runs out: the person gets the plain sentence (400), not a 500.
    mockForceLimit = -1;
    try {
      await expect(controller.plan(user, body)).rejects.toThrow(/too much to preview/);
      await expect(controller.plan(user, body)).rejects.toBeInstanceOf(BadRequestException);
    } finally {
      mockForceLimit = null;
    }
  });

  it('says so at the preview too, before the person fills anything in', async () => {
    const { controller } = make({ basemap: 'bm-osm' });
    await expect(controller.plan(user, body)).rejects.toThrow(/no other basemap that does/);
  });

  const usgs = {
    id: 'bm-usgs',
    orgId: 'o1',
    title: 'Satellite (US only)',
    data: {
      version: 1,
      kind: 'tile-url',
      seededKey: 'satellite',
      tileUrl:
        'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}',
    },
  };

  it('uses the USGS basemap for a US map instead of refusing, and says so (#1489)', async () => {
    const { controller, jobs } = make({
      basemap: 'bm-osm',
      center: [-80.2, 38.9],
      listed: [usgs],
    });
    const planned = await controller.plan(user, body);
    expect(planned.warnings).toMatchObject({
      basemapSwap: { from: 'tile.openstreetmap.org', to: 'Satellite (US only)' },
    });
    await controller.create(user, body);
    expect(jobs.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        plan: expect.objectContaining({
          warnings: expect.objectContaining({ basemapSwap: expect.any(Object) }),
        }),
      }),
    );
  });

  it('does not fall back to USGS outside the US', async () => {
    const { controller } = make({ basemap: 'bm-osm', center: [2.35, 48.85], listed: [usgs] });
    await expect(controller.plan(user, body)).rejects.toThrow(/no other basemap that does/);
  });

  it('keeps the basemap message under the 300 characters a client error may carry', async () => {
    const { controller } = make({ basemap: 'bm-osm' });
    const err = (await controller.plan(user, body).catch((e: unknown) => e)) as Error;
    expect(err.message.length).toBeLessThan(300);
  });

  it('refuses an index layer that is not a data layer', async () => {
    const { controller } = make();
    const withIndex = {
      ...body,
      index: { layers: [{ itemId: LAYER, layerKey: 'main', field: 'name' }] },
    };
    // The map check passes (type map), the layer check sees a map too.
    await expect(controller.create(user, withIndex)).rejects.toThrow(/not a data layer/);
  });

  it('refuses while the organization already has a book, and names the holder', async () => {
    const own = make({ active: true });
    await expect(own.controller.create(user, body)).rejects.toBeInstanceOf(ConflictException);
    const other = make({ active: true, holder: 'u9' });
    await expect(other.controller.create(user, body)).rejects.toThrow(/Pat Lee/);
    expect(other.jobs.enqueue).not.toHaveBeenCalled();
  });

  it('limits how many books one person starts in an hour', async () => {
    const { controller, jobs } = make({ recent: 6 });
    await expect(controller.create(user, body)).rejects.toMatchObject({ status: 429 });
    expect(jobs.enqueue).not.toHaveBeenCalled();
  });

  it('lists and reads in the caller org, admins widened', async () => {
    const { controller, jobs } = make();
    await controller.list(user);
    expect(jobs.listForUser).toHaveBeenCalledWith('o1', 'u1', false);
    await controller.list(admin);
    expect(jobs.listForUser).toHaveBeenLastCalledWith('o1', 'u2', true);
    await controller.get(user, JOB);
    expect(jobs.getForUser).toHaveBeenCalledWith('o1', 'u1', JOB, false);
  });

  it('answers 404 for a book that is not theirs', async () => {
    const { controller } = make({ job: null });
    await expect(controller.get(user, JOB)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.downloadLink(user, JOB)).rejects.toBeInstanceOf(NotFoundException);
    await expect(controller.remove(user, JOB)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('mints a download link only for a finished book', async () => {
    const waiting = make();
    await expect(waiting.controller.downloadLink(user, JOB)).rejects.toThrow(/not ready/);
    const expired = make({ job: { state: 'expired' } });
    await expect(expired.controller.downloadLink(user, JOB)).rejects.toThrow(/expired/);
    const ready = make({ job: { state: 'succeeded', storageKey: 'org-export/o1/x' } });
    const out = await ready.controller.downloadLink(user, JOB);
    expect(out.url).toContain('https://');
    expect(ready.storage.presignDownload).toHaveBeenCalledWith(
      'org-export/o1/x',
      expect.anything(),
      expect.objectContaining({ contentType: 'application/pdf' }),
    );
  });

  it('will not delete a running book, and removes the file of a finished one', async () => {
    const running = make({ job: { state: 'running' } });
    await expect(running.controller.remove(user, JOB)).rejects.toBeInstanceOf(ConflictException);
    const done = make({ job: { state: 'succeeded', storageKey: 'org-export/o1/x' } });
    await done.controller.remove(user, JOB);
    expect(done.storage.deleteObject).toHaveBeenCalled();
    expect(done.jobs.delete).toHaveBeenCalledWith('o1', JOB);
    const stuck = make({ job: { state: 'failed', storageKey: 'k' }, deleteOk: false });
    await expect(stuck.controller.remove(user, JOB)).rejects.toBeInstanceOf(ConflictException);
    expect(stuck.jobs.delete).not.toHaveBeenCalled();
  });
});

describe('fileStem', () => {
  it('keeps letters and digits, drops accents, never empty', () => {
    expect(fileStem('Café du Nord / 2026')).toBe('Cafe-du-Nord-2026');
    expect(fileStem('???')).toBe('map-book');
  });

  it('never names a layer the caller cannot read in the zoom range warning', async () => {
    const layer = (id: string, title: string) => ({
      id,
      title,
      visible: true,
      source: { kind: 'data-layer', itemId: id, layerKey: 'k' },
      scale: {
        minZoom: null,
        maxZoom: 5,
        scaleWithZoom: true,
        labelsMinZoom: null,
        labelsMaxZoom: null,
      },
    });
    const layers = [layer('a', 'Public trees'), layer('b', 'Private wells')];
    const open = make({ layers });
    const all = await open.controller.plan(user, body);
    expect(all.warnings.outOfRangeLayers).toEqual(['Public trees', 'Private wells']);
    const limited = make({ layers, readableLayers: ['a'] });
    const some = await limited.controller.plan(user, body);
    expect(some.warnings.outOfRangeLayers).toEqual(['Public trees']);
    expect(JSON.stringify(some)).not.toContain('Private wells');
  });
});
