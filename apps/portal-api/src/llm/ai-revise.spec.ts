// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, NotFoundException } from '@nestjs/common';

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
        before: { field: 'height', unit: 'meters' },
        after: { field: 'height', unit: 'feet' },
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
    assertCanEdit: jest.fn(async () => {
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
    update: jest.fn(async () => ({})),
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
  const service = new AiReviseService(
    items as never,
    config as never,
    client as never,
    quota as never,
    builds as never,
  );
  const user = { id: 'u', orgId: 'o', orgRole: 'contributor', capabilities: new Set(['can_publish_items']) };
  return { service, user, items, client, quota, builds };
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
