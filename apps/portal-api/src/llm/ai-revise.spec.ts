// SPDX-License-Identifier: AGPL-3.0-or-later
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';

import { AiReviseService } from './ai-revise.service.js';
import { applyRevision, describeChanges, parseRevision, type RevisableLayer } from './revision-plan.js';

const SRC = '55555555-5555-4555-8555-555555555555';
const MAP = '66666666-6666-4666-8666-666666666666';

const known = new Map<string, RevisableLayer>([
  [
    'ml1',
    {
      id: 'ml1',
      title: 'Buildings',
      info: {
        geometry: 'polygon',
        names: new Set(['name', 'height']),
        numeric: new Set(['height']),
        isNew: false,
      },
    },
  ],
]);

function mapData() {
  return {
    version: 1,
    basemap: '',
    center: [0, 0],
    zoom: 10,
    pitch: 0,
    bearing: 0,
    layers: [
      {
        id: 'ml1',
        title: 'Buildings',
        source: { kind: 'data-layer', itemId: SRC, layerKey: 'buildings' },
        renderer: { kind: 'simple' },
        style: {
          point: { color: '#000000' },
          line: { color: '#000000' },
          polygon: { fillColor: '#000000', strokeColor: '#000000' },
        },
      },
    ],
  };
}

describe('parseRevision', () => {
  it('reads a style, a color and 3D, and leaves the rest', () => {
    const rev = parseRevision(
      JSON.stringify({
        summary: 'Seven classes',
        layers: [
          {
            layerId: 'ml1',
            color: '#C2410C',
            renderer: { kind: 'class-breaks', field: 'height', classes: 7 },
            extrusion: { field: 'height', unit: 'feet' },
          },
        ],
        notDone: ['Add a legend'],
      }),
      known,
    );
    expect(rev.layers[0]).toMatchObject({
      color: '#c2410c',
      renderer: { kind: 'class-breaks', classes: 7 },
      extrusion: { field: 'height', unit: 'feet' },
    });
    expect(rev.pitch).toBeNull();
    expect(rev.notDone).toEqual([{ source: 'model', text: 'Add a legend' }]);
  });

  it('drops a layer that is not in the map, and a bad style, with a note', () => {
    const rev = parseRevision(
      JSON.stringify({
        layers: [
          { layerId: 'nope', color: '#000000' },
          { layerId: 'ml1', renderer: { kind: 'class-breaks', field: 'name' } },
        ],
      }),
      known,
    );
    expect(rev.layers).toEqual([]);
    expect(rev.notDone.every((note) => note.source === 'server')).toBe(true);
    expect(rev.notDone).toHaveLength(2);
  });

  it('refuses a reply that is not JSON', () => {
    expect(() => parseRevision('no', known)).toThrow();
  });
});

describe('describeChanges covers everything approve writes', () => {
  it('shows a color that only moved a point or line slot', () => {
    const data = mapData();
    data.layers[0]!.style.point.color = '#111111';
    data.layers[0]!.style.line.color = '#111111';
    data.layers[0]!.style.polygon.fillColor = '#c2410c';
    data.layers[0]!.style.polygon.strokeColor = '#c2410c';
    const rev = parseRevision(
      JSON.stringify({ layers: [{ layerId: 'ml1', color: '#c2410c' }] }),
      known,
    );
    const next = applyRevision(data as never, rev, new Map(), []);
    const changes = describeChanges(data as never, next, 'T', null);
    expect(changes).toEqual([
      expect.objectContaining({ what: 'color', before: '#111111', after: '#c2410c' }),
    ]);
  });

  it('shows a change of 3D unit on its own', () => {
    const data = mapData();
    data.pitch = 40;
    (data.layers[0]!.style.polygon as Record<string, unknown>).extrusion = {
      enabled: true,
      heightField: 'height',
      heightMultiplier: 1,
    };
    const rev = parseRevision(
      JSON.stringify({ layers: [{ layerId: 'ml1', extrusion: { field: 'height', unit: 'feet' } }] }),
      known,
    );
    const next = applyRevision(data as never, rev, new Map(), []);
    const changes = describeChanges(data as never, next, 'T', null);
    expect(changes).toEqual([
      expect.objectContaining({
        what: 'extrusion',
        before: { field: 'height', unit: 'meters', multiplier: 1 },
        after: { field: 'height', unit: 'feet', multiplier: 0.3048 },
      }),
    ]);
  });
});

describe('applyRevision', () => {
  it('changes only what it names and never mutates the original', () => {
    const data = mapData();
    const before = JSON.stringify(data);
    const rev = parseRevision(
      JSON.stringify({ layers: [{ layerId: 'ml1', color: '#c2410c', extrusion: { field: 'height' } }] }),
      known,
    );
    const next = applyRevision(data as never, rev, new Map(), []);
    expect(JSON.stringify(data)).toBe(before);
    expect(next.layers[0]!.style.polygon.fillColor).toBe('#c2410c');
    expect(next.layers[0]!.style.polygon.extrusion).toMatchObject({ enabled: true, heightField: 'height' });
    // Raised with no pitch given: the camera tilts so the height shows.
    expect(next.pitch).toBe(55);
    expect(next.zoom).toBe(10);
    const changes = describeChanges(data as never, next, 'T', null);
    expect(changes.map((c) => c.what)).toEqual(['pitch', 'color', 'extrusion']);
    expect(changes[1]).toMatchObject({ layerTitle: 'Buildings', before: '#000000', after: '#c2410c' });
  });

  it('shows one line per layer, never cut off, when every layer changes', () => {
    const data = mapData();
    const layers = Array.from({ length: 12 }, (_, i) => ({
      ...structuredClone(data.layers[0]!),
      id: `l${i}`,
      title: `Layer ${i}`,
    }));
    const many = { ...data, layers };
    const wide = new Map<string, RevisableLayer>(
      layers.map((l) => [l.id, { id: l.id, title: l.title, info: known.get('ml1')!.info }]),
    );
    const rev = parseRevision(
      JSON.stringify({ layers: layers.map((l) => ({ layerId: l.id, color: '#1d4ed8' })) }),
      wide,
    );
    const next = applyRevision(many as never, rev, new Map(), []);
    const changes = describeChanges(many as never, next, 'T', null);
    expect(changes).toHaveLength(12);
    expect(changes.every((c) => c.what === 'color')).toBe(true);
  });
});

function setup(opts: { canEdit?: boolean; answer?: string } = {}) {
  const map = {
    id: MAP,
    type: 'map',
    title: 'Old title',
    orgId: 'o',
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    data: mapData(),
  };
  const items = {
    assertCanConfigure: jest.fn(async () => {
      if (opts.canEdit === false) throw new ForbiddenException();
    }),
    get: jest.fn(async (_u: unknown, id: string) => {
      if (id === MAP) return map;
      if (id === SRC) {
        return {
          id: SRC,
          type: 'data_layer',
          orgId: 'o',
          title: 'Buildings',
          data: {
            layers: [
              {
                id: 'buildings',
                geometryType: 'polygon',
                fields: [
                  { name: 'name', type: 'string' },
                  { name: 'height', type: 'number' },
                ],
              },
            ],
          },
        };
      }
      throw new NotFoundException();
    }),
    update: jest.fn(async () => ({ updatedAt: new Date('2026-01-02T00:00:00Z') })),
    create: jest.fn(),
  };
  const answer =
    opts.answer ??
    JSON.stringify({
      summary: 'Seven classes',
      title: 'New title',
      layers: [{ layerId: 'ml1', renderer: { kind: 'class-breaks', field: 'height', classes: 7 } }],
    });
  const client = { complete: jest.fn(async () => answer) };
  const quota = { consume: jest.fn(async () => undefined) };
  const config = { loadUsable: jest.fn(async () => ({})) };
  const builds = {
    measuredRenderer: jest.fn(async () => ({
      kind: 'class-breaks',
      field: 'height',
      stops: [1, 2, 3, 4, 5, 6],
      colors: ['#1', '#2', '#3', '#4', '#5', '#6', '#7'],
    })),
  };
  const taken: Array<{ id: string; itemId: string; note: string | null; data: unknown }> = [];
  const snapshots = {
    list: jest.fn(async () => taken.map((row) => ({ id: row.id, note: row.note }))),
    get: jest.fn(async (id: string) => {
      const row = taken.find((entry) => entry.id === id);
      if (!row) throw new NotFoundException();
      return row;
    }),
  };
  // Saving with a snapshot note takes the snapshot of what was there, as the real service does.
  items.update.mockImplementation((async (_u: unknown, id: string, _i: unknown, opts?: { snapshotNote?: string }) => {
    if (opts?.snapshotNote) {
      taken.unshift({ id: `snap-${taken.length + 1}`, itemId: id, note: opts.snapshotNote, data: structuredClone(map.data) });
    }
    return { updatedAt: new Date('2026-01-02T00:00:00Z') };
  }) as never);
  const service = new AiReviseService(
    items as never,
    config as never,
    client as never,
    quota as never,
    builds as never,
    snapshots as never,
  );
  const user = { id: 'u', orgId: 'o', orgRole: 'contributor', capabilities: new Set(['can_publish_items']) };
  return { service, user, items, client, quota, builds, taken, map };
}

describe('AiReviseService', () => {
  it('previews a change, writes nothing, spends one use', async () => {
    const { service, user, items, quota, client } = setup();
    const out = await service.preview(user as never, MAP, 'make it 7 classes');
    expect(items.update).not.toHaveBeenCalled();
    expect(items.create).not.toHaveBeenCalled();
    expect(client.complete).toHaveBeenCalledTimes(1);
    expect(quota.consume).toHaveBeenCalledTimes(1);
    expect(out.changes.map((c) => c.what)).toEqual(['title', 'style']);
    expect(out.changes[1]).toMatchObject({
      layerTitle: 'Buildings',
      before: { kind: 'simple' },
      after: { kind: 'class-breaks', field: 'height', classes: 7 },
    });
    expect(out.baseUpdatedAt).toBe('2026-01-01T00:00:00.000Z');
  });

  it('refuses a person who cannot edit the map before any model call', async () => {
    const { service, user, client, quota } = setup({ canEdit: false });
    await expect(service.preview(user as never, MAP, 'x')).rejects.toBeInstanceOf(ForbiddenException);
    expect(client.complete).not.toHaveBeenCalled();
    expect(quota.consume).not.toHaveBeenCalled();
  });

  it('approves in place on the same item, with no model call and no new item', async () => {
    const { service, user, items, client, quota } = setup();
    const preview = await service.preview(user as never, MAP, 'x');
    client.complete.mockClear();
    quota.consume.mockClear();
    const done = await service.approve(user as never, MAP, preview.revision, preview.baseUpdatedAt);
    expect(client.complete).not.toHaveBeenCalled();
    expect(quota.consume).not.toHaveBeenCalled();
    expect(items.create).not.toHaveBeenCalled();
    expect(items.update).toHaveBeenCalledTimes(1);
    const [, id, input] = items.update.mock.calls[0] as unknown as [unknown, string, Record<string, unknown>];
    expect(id).toBe(MAP);
    expect(input.title).toBe('New title');
    expect(input.expectedUpdatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(done.itemId).toBe(MAP);
  });

  it('refuses another version, an empty change, and a non-map', async () => {
    const { service, user, items } = setup();
    await expect(
      service.approve(user as never, MAP, { version: 99, layers: [] }, 'x'),
    ).rejects.toMatchObject({ response: { code: 'ai_plan_version' } });
    await expect(
      service.approve(user as never, MAP, { version: 1, layers: [] }, 'x'),
    ).rejects.toMatchObject({ response: { code: 'ai_revision_empty' } });
    items.get.mockResolvedValueOnce({ id: MAP, type: 'form', title: 'F', data: {} } as never);
    await expect(
      service.approve(user as never, MAP, { version: 1, layers: [] }, 'x'),
    ).rejects.toMatchObject({ response: { code: 'ai_revise_unsupported' } });
    expect(items.update).not.toHaveBeenCalled();
  });

  it('does not let an edited change name a layer outside the map', async () => {
    const { service, user, items } = setup();
    await expect(
      service.approve(user as never, MAP, {
        version: 1,
        layers: [{ layerId: 'other', color: '#000000' }],
      }, 'x'),
    ).rejects.toMatchObject({ response: { code: 'ai_revision_empty' } });
    expect(items.update).not.toHaveBeenCalled();
  });

  it('treats a change that sets what is already there as no change', async () => {
    const { service, user, items } = setup();
    await expect(
      service.approve(
        user as never,
        MAP,
        { version: 1, title: 'Old title', layers: [{ layerId: 'ml1', color: '#000000' }] },
        '2026-01-01T00:00:00.000Z',
      ),
    ).rejects.toMatchObject({ response: { code: 'ai_revision_empty' } });
    expect(items.update).not.toHaveBeenCalled();
  });

  it('is refused for a person who cannot publish', async () => {
    const { service, client } = setup();
    const viewer = { id: 'v', orgId: 'o', orgRole: 'viewer', capabilities: new Set<string>() };
    await expect(service.preview(viewer as never, MAP, 'x')).rejects.toBeInstanceOf(ForbiddenException);
    expect(client.complete).not.toHaveBeenCalled();
  });
});

describe('app revisions', () => {
  const viewerApp = {
    version: 1,
    template: 'viewer',
    config: { template: 'viewer', viewer: { version: 1, mapId: MAP, targets: [], tools: ['select', 'legend'] } },
  };

  function appSetup(app: unknown, answer: unknown) {
    const base = setup({ answer: JSON.stringify(answer) });
    const row = {
      id: 'app1',
      type: 'web_app',
      title: 'App',
      orgId: 'o',
      updatedAt: new Date('2026-01-01T00:00:00Z'),
      data: app,
    };
    const real = base.items.get.getMockImplementation()!;
    base.items.get.mockImplementation((async (u: unknown, id: string) => (id === 'app1' ? row : real(u, id))) as never);
    return base;
  }

  it('adds and removes tools on a viewer, in place, without creating anything', async () => {
    const { service, user, items } = appSetup(viewerApp, { add: ['print', 'measure'], remove: ['legend'] });
    const preview = await service.preview(user as never, 'app1', 'print and measure, no legend');
    expect(preview.changes).toEqual(
      expect.arrayContaining([
        { scope: 'app', what: 'widget-added', widget: 'print' },
        { scope: 'app', what: 'widget-added', widget: 'measure' },
        { scope: 'app', what: 'widget-removed', widget: 'legend' },
      ]),
    );
    await service.approve(user as never, 'app1', preview.revision, preview.baseUpdatedAt);
    const [, id, input] = items.update.mock.calls[0] as unknown as [unknown, string, { data: typeof viewerApp }];
    expect(id).toBe('app1');
    expect(input.data.config.viewer.tools).toEqual(['select', 'print', 'measure']);
    expect(items.create).not.toHaveBeenCalled();
  });

  it('says so when a viewer is asked for a custom-only widget', async () => {
    const { service, user } = appSetup(viewerApp, { add: ['whats-here'] });
    const preview = await service.preview(user as never, 'app1', 'what is here');
    expect(preview.changes).toEqual([]);
    expect(preview.notes.some((note) => /only in a custom app/.test(note.text))).toBe(true);
  });

  it('adds a widget to a custom app in a free row and takes one off', async () => {
    const custom = {
      version: 1,
      template: 'custom',
      config: {
        template: 'custom',
        custom: {
          version: 5,
          mapId: MAP,
          targets: [],
          pages: [
            {
              id: 'home',
              title: 'Home',
              widgets: [
                { id: 'w_map', kind: 'map', layout: { col: 1, row: 1, colSpan: 36, rowSpan: 48 }, config: { kind: 'map' } },
                { id: 'w_legend', kind: 'legend', layout: { col: 37, row: 1, colSpan: 12, rowSpan: 16 }, config: { kind: 'legend', mapWidgetId: 'w_map' } },
              ],
            },
          ],
        },
      },
    };
    const { service, user, items } = appSetup(custom, { add: ['search'], remove: ['legend'] });
    const preview = await service.preview(user as never, 'app1', 'search, no legend');
    await service.approve(user as never, 'app1', preview.revision, preview.baseUpdatedAt);
    const [, , input] = items.update.mock.calls[0] as unknown as [
      unknown,
      string,
      { data: { config: { custom: { pages: Array<{ widgets: Array<{ id: string; kind: string; layout: { row: number } }> }> } } } },
    ];
    const widgets = input.data.config.custom.pages[0]!.widgets;
    expect(widgets.map((w) => w.kind).sort()).toEqual(['map', 'search']);
    // Under the map, not on top of it.
    expect(widgets.find((w) => w.kind === 'search')!.layout.row).toBeGreaterThanOrEqual(49);
  });

  const wid = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({
    id,
    kind,
    layout: { col: 1, row: 1, colSpan: 4, rowSpan: 4 },
    config: { kind, mapWidgetId: 'w_map', ...extra },
  });
  const customOf = (pages: unknown[], version = 5) => ({
    version: 1,
    template: 'custom',
    config: { template: 'custom', custom: { version, mapId: MAP, targets: [], pages } },
  });
  const savedWidgets = (calls: unknown[][]) =>
    (calls[0] as unknown as [unknown, string, { data: { config: { custom: { pages: Array<{ widgets: Array<Record<string, unknown> & { id: string; kind: string; layout: { col: number; row: number } }> }> } } } }])[2].data.config.custom.pages;

  it('only changes and reports the first page of a multi-page app', async () => {
    const app = customOf([
      { id: 'p1', title: 'One', widgets: [wid('w_map', 'map'), wid('a', 'legend')] },
      { id: 'p2', title: 'Two', widgets: [wid('b', 'legend'), wid('c', 'search')] },
    ]);
    const { service, user, items } = appSetup(app, { remove: ['legend'], add: ['search'] });
    const preview = await service.preview(user as never, 'app1', 'x');
    // Search is on page 2 only, so on page 1 it is added; the page 1 legend is removed.
    expect(preview.changes).toEqual(
      expect.arrayContaining([
        { scope: 'app', what: 'widget-removed', widget: 'legend' },
        { scope: 'app', what: 'widget-added', widget: 'search' },
      ]),
    );
    await service.approve(user as never, 'app1', preview.revision, preview.baseUpdatedAt);
    const pages = savedWidgets(items.update.mock.calls as never);
    expect(pages[0]!.widgets.map((w) => w.kind).sort()).toEqual(['map', 'search']);
    expect(pages[1]!.widgets.map((w) => w.id)).toEqual(['b', 'c']);
  });

  it('puts new widgets in the current grid on an app saved in the first grid', async () => {
    const app = customOf(
      [{ id: 'p1', title: 'One', widgets: [{ ...wid('w_map', 'map'), layout: { col: 1, row: 1, colSpan: 9, rowSpan: 12 } }] }],
      1,
    );
    const { service, user, items } = appSetup(app, { add: ['search'] });
    const preview = await service.preview(user as never, 'app1', 'x');
    await service.approve(user as never, 'app1', preview.revision, preview.baseUpdatedAt);
    const [, , input] = items.update.mock.calls[0] as unknown as [unknown, string, { data: { config: { custom: { version: number } } } }];
    expect(input.data.config.custom.version).toBe(5);
    const widgets = savedWidgets(items.update.mock.calls as never)[0]!.widgets;
    const map = widgets.find((w) => w.kind === 'map')!;
    const search = widgets.find((w) => w.kind === 'search')!;
    // The map was scaled to the current grid, and the new widget sits below it.
    expect(map.layout).toMatchObject({ colSpan: 9 * 16, rowSpan: 12 * 16 });
    expect(search.layout.row).toBeGreaterThanOrEqual(1 + 12 * 16);
  });

  it('sees and removes a tool inside a container, and does not reuse its id', async () => {
    const app = customOf([
      {
        id: 'p1',
        title: 'One',
        widgets: [
          wid('w_map', 'map'),
          { ...wid('box', 'container'), config: { kind: 'container', widgets: [wid('w_legend', 'legend')] } },
        ],
      },
    ]);
    const { service, user, items } = appSetup(app, { remove: ['legend'], add: ['print'] });
    const preview = await service.preview(user as never, 'app1', 'x');
    expect(preview.changes).toEqual(
      expect.arrayContaining([{ scope: 'app', what: 'widget-removed', widget: 'legend' }]),
    );
    await service.approve(user as never, 'app1', preview.revision, preview.baseUpdatedAt);
    const box = savedWidgets(items.update.mock.calls as never)[0]!.widgets.find((w) => w.id === 'box')!;
    expect((box.config as { widgets: unknown[] }).widgets).toEqual([]);
  });

  it('does not fail on a viewer that has no tools list', async () => {
    const app = { version: 1, template: 'viewer', config: { template: 'viewer', viewer: { version: 1, mapId: MAP, targets: [] } } };
    const { service, user, items } = appSetup(app, { add: ['print'] });
    const preview = await service.preview(user as never, 'app1', 'x');
    await service.approve(user as never, 'app1', preview.revision, preview.baseUpdatedAt);
    const [, , input] = items.update.mock.calls[0] as unknown as [unknown, string, { data: { config: { viewer: { tools: string[] } } } }];
    expect(input.data.config.viewer.tools).toEqual(['print']);
  });

  it('refuses an app of another template before any model call', async () => {
    const { service, user, client } = appSetup({ version: 1, template: 'editor', config: {} }, {});
    await expect(service.preview(user as never, 'app1', 'x')).rejects.toMatchObject({
      response: { code: 'ai_revise_unsupported' },
    });
    expect(client.complete).not.toHaveBeenCalled();
  });
});

describe('undo of an AI change', () => {
  it('puts back the exact data and the title, only for its own snapshot', async () => {
    const { service, user, items, taken, map } = setup();
    const original = structuredClone(map.data);
    const preview = await service.preview(user as never, MAP, 'x');
    const done = await service.approve(user as never, MAP, preview.revision, preview.baseUpdatedAt);
    expect(done.snapshotId).toBe(taken[0]!.id);
    expect(done.updatedAt).toBe('2026-01-02T00:00:00.000Z');
    // The state before was snapshotted first, with the title.
    expect(taken[0]!.data).toEqual(original);
    expect(taken[0]!.note).toContain('Old title');

    items.update.mockClear();
    await service.undo(user as never, MAP, done.snapshotId!, done.updatedAt);
    const [, id, input] = items.update.mock.calls[0] as unknown as [
      unknown,
      string,
      { data: unknown; title?: string; expectedUpdatedAt: string },
    ];
    expect(id).toBe(MAP);
    expect(input.data).toEqual(original);
    expect(input.title).toBe('Old title');
    expect(input.expectedUpdatedAt).toBe(done.updatedAt);
    expect(items.create).not.toHaveBeenCalled();
  });

  it('refuses a snapshot that is not an AI change, or belongs to another item', async () => {
    const { service, user, taken, items } = setup();
    taken.push({ id: 'manual', itemId: MAP, note: 'pre-update', data: {} });
    taken.push({ id: 'other', itemId: 'someone-else', note: 'ai-revise:{}', data: {} });
    for (const id of ['manual', 'other']) {
      await expect(service.undo(user as never, MAP, id, 'x')).rejects.toMatchObject({
        response: { code: 'ai_undo_unavailable' },
      });
    }
    expect(items.update).not.toHaveBeenCalled();
  });

  it('is a conflict, not an overwrite, when the item was saved since', async () => {
    const { service, user, items } = setup();
    const preview = await service.preview(user as never, MAP, 'x');
    const done = await service.approve(user as never, MAP, preview.revision, preview.baseUpdatedAt);
    items.update.mockRejectedValueOnce(new ConflictException());
    await expect(
      service.undo(user as never, MAP, done.snapshotId!, done.updatedAt),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('needs edit access', async () => {
    const { service, user, taken } = setup({ canEdit: false });
    taken.push({ id: 's', itemId: MAP, note: 'ai-revise:{}', data: {} });
    await expect(service.undo(user as never, MAP, 's', 'x')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('undo and approve edge cases', () => {
  it('returns the snapshot this approve made, not the newest AI one', async () => {
    const { service, user, taken } = setup();
    const preview = await service.preview(user as never, MAP, 'x');
    // A change that lost a race left a newer AI snapshot behind.
    const real = taken.unshift.bind(taken);
    taken.unshift = ((...rows: typeof taken) => {
      const out = real(...rows);
      taken.unshift = real as never;
      real({ id: 'racer', itemId: MAP, note: 'ai-revise:{"title":"x","token":"other"}', data: {} });
      return out;
    }) as never;
    const done = await service.approve(user as never, MAP, preview.revision, preview.baseUpdatedAt);
    expect(done.snapshotId).not.toBe('racer');
    expect(taken.find((row) => row.id === done.snapshotId)!.note).toContain('token');
  });

  it('still undoes when AI build has been turned off', async () => {
    const { service, user, taken } = setup();
    taken.push({ id: 's', itemId: MAP, note: 'ai-revise:{"title":"Old title"}', data: mapData() });
    process.env.PORTAL_AI_DISABLE_BUILD = '1';
    try {
      await expect(service.undo(user as never, MAP, 's', 'x')).resolves.toMatchObject({ itemId: MAP });
    } finally {
      delete process.env.PORTAL_AI_DISABLE_BUILD;
    }
  });

  it('answers an unknown snapshot like one that is not usable', async () => {
    const { service, user } = setup();
    await expect(service.undo(user as never, MAP, 'nope', 'x')).rejects.toMatchObject({
      response: { code: 'ai_undo_unavailable' },
    });
  });
});
