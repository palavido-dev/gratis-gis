// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';
import type { MapData } from '@gratis-gis/shared-types';

import { AiBuildService } from './ai-build.service.js';
import { parseBuildPlan, toWirePlan, PLAN_VERSION, type CatalogLayer } from './build-plan.js';

const BUILDINGS = '55555555-5555-4555-8555-555555555555';
const catalog: CatalogLayer[] = [
  {
    id: BUILDINGS,
    title: 'Buildings',
    layerKey: 'buildings',
    geometry: 'polygon',
    fields: ['name', 'height'],
    fieldTypes: { name: 'string', height: 'number' },
  },
];

const MODEL_ANSWER = JSON.stringify({
  summary: 'Buildings in 3D with an app.',
  layers: [
    { ref: 'buildings', reuseItemId: BUILDINGS },
    {
      ref: 'notes',
      title: 'Notes',
      geometry: 'point',
      fields: [{ name: 'text', label: 'Text', type: 'string' }],
    },
  ],
  map: {
    title: 'Buildings',
    pitch: 60,
    layers: [
      {
        ref: 'buildings',
        renderer: { kind: 'class-breaks', field: 'height', classes: 3 },
        extrusion: { field: 'height' },
      },
      { ref: 'notes' },
    ],
  },
  form: {
    title: 'Note',
    layerRef: 'notes',
    questions: [{ id: 'text', type: 'text', label: 'Text', required: true }],
  },
  app: {
    title: 'App',
    widgets: ['whats-here', { kind: 'attribute-table', layerRef: 'notes' }],
  },
  notDone: ['Shadows'],
});

async function previewPlan(
  service: AiBuildService,
  user: unknown,
  instruction: string,
  answers: Array<{ question: string; answer: string }> = [],
) {
  const out = await service.preview(user as never, instruction, answers);
  if (out.kind !== 'plan') throw new Error('expected a plan, got questions');
  return out;
}

describe('the plan in its edited shape', () => {
  it('has a version', () => {
    expect(parseBuildPlan(MODEL_ANSWER, catalog).version).toBe(PLAN_VERSION);
  });

  it('reads back to the same plan', () => {
    const plan = parseBuildPlan(MODEL_ANSWER, catalog);
    const again = parseBuildPlan(JSON.stringify(toWirePlan(plan)), catalog);
    expect(again).toEqual(plan);
  });

  it('keeps the server\'s notes out of the wire plan and works them out again', () => {
    const answer = JSON.stringify({
      ...JSON.parse(MODEL_ANSWER),
      map: {
        title: 'M',
        layers: [{ ref: 'buildings', renderer: { kind: 'class-breaks', field: 'storeys' } }],
      },
      app: null,
      form: null,
    });
    const plan = parseBuildPlan(answer, catalog);
    expect(plan.notDone.map((note) => note.source)).toEqual(['server', 'model']);
    const wire = toWirePlan(plan);
    expect(wire.notDone).toEqual(['Shadows']);
    // A client that sent a server note back does not get it twice.
    const echoed = { ...wire, notDone: [{ source: 'server', text: 'old note' }, 'Shadows'] };
    expect(parseBuildPlan(JSON.stringify(echoed), catalog).notDone).toEqual([
      { source: 'model', text: 'Shadows' },
    ]);
  });
});

function setup(opts: { canPublish?: boolean; answer?: string } = {}) {
  const created: Array<{ type: string; title: string; data: unknown }> = [];
  const items = {
    list: jest.fn(async () => [
      {
        id: BUILDINGS,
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
      },
    ]),
    get: jest.fn(async (_u: unknown, id: string) => {
      if (id !== BUILDINGS) throw new NotFoundException();
      return {
        id: BUILDINGS,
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
    }),
    create: jest.fn(async (_u: unknown, input: { type: string; title: string; data: unknown }) => {
      created.push(input);
      return { id: `new-${created.length}` };
    }),
    update: jest.fn(async () => ({})),
    remove: jest.fn(async () => undefined),
  };
  const complete = jest.fn(async (..._a: unknown[]) => opts.answer ?? MODEL_ANSWER);
  const client = {
    complete,
    completeDetailed: async (...a: unknown[]) => ({ text: await complete(...a), truncated: false }),
  };
  const quota = { consume: jest.fn(async () => undefined) };
  const config = { loadUsable: jest.fn(async () => ({})) };
  const stats = {
    histogram: jest.fn(async () => ({
      min: 1,
      max: 30,
      bins: [
        { lower: 1, upper: 2, count: 10 },
        { lower: 10, upper: 11, count: 10 },
        { lower: 29, upper: 30, count: 10 },
      ],
    })),
    commonValues: jest.fn(async () => null),
  };
  const service = new AiBuildService(
    items as never,
    config as never,
    client as never,
    quota as never,
    stats as never,
  );
  const caps = opts.canPublish === false ? [] : ['can_publish_items'];
  const user = { id: 'u', orgId: 'o', orgRole: 'contributor', capabilities: new Set(caps) };
  return { service, user, created, items, client, quota };
}

describe('AiBuildService.preview', () => {
  it('creates nothing, spends one use, and returns the plan to edit', async () => {
    const { service, user, items, quota, client } = setup();
    const preview = await previewPlan(service, user, 'buildings in 3D');
    expect(items.create).not.toHaveBeenCalled();
    expect(client.complete).toHaveBeenCalledTimes(1);
    expect(quota.consume).toHaveBeenCalledTimes(1);
    expect(preview.plan.version).toBe(PLAN_VERSION);
    expect(preview.notes).toEqual([{ source: 'model', text: 'Shadows' }]);
  });

  it('is refused for a person who cannot publish, before any model call', async () => {
    const { service, user, client, quota } = setup({ canPublish: false });
    await expect(service.preview(user as never, 'x')).rejects.toThrow(/contributor or admin/);
    expect(client.complete).not.toHaveBeenCalled();
    expect(quota.consume).not.toHaveBeenCalled();
  });
});

describe('AiBuildService.approve', () => {
  it('builds exactly what the person edited, with no model call and no quota', async () => {
    const { service, user, created, client, quota } = setup();
    const { plan } = await previewPlan(service, user, 'x');
    (plan as { summary: string }).summary = 'My own words.';
    (plan.map as { title: string }).title = 'Renamed map';
    ((plan.app as { widgets: unknown[] }).widgets as unknown[]).shift();
    ((plan.layers as Array<{ title: string }>)[1]!).title = 'My notes';

    client.complete.mockClear();
    quota.consume.mockClear();
    const result = await service.approve(user as never, plan);

    expect(client.complete).not.toHaveBeenCalled();
    expect(quota.consume).not.toHaveBeenCalled();
    expect(result.summary).toBe('My own words.');
    expect(created.map((item) => item.title)).toEqual([
      'My notes',
      'Renamed map',
      'Note',
      'App',
    ]);
    const map = created.find((item) => item.type === 'map')!.data as MapData;
    expect(map.layers[0]!.renderer.kind).toBe('class-breaks');
    expect(map.layers[0]!.style.polygon.extrusion?.enabled).toBe(true);
    // The What's Here widget was removed, so the app is the plain viewer.
    const app = created.find((item) => item.type === 'web_app')!.data as { template: string };
    expect(app.template).toBe('viewer');
  });

  it('removes a part the person deleted', async () => {
    const { service, user, created } = setup();
    const { plan } = await previewPlan(service, user, 'x');
    plan.map = null;
    plan.app = null;
    plan.form = null;
    await service.approve(user as never, plan);
    expect(created.map((item) => item.type)).toEqual(['data_layer']);
  });

  it('refuses a layer id the caller cannot read, and creates nothing', async () => {
    const { service, user, items } = setup();
    const { plan } = await previewPlan(service, user, 'x');
    (plan.layers as Array<{ reuseItemId: string | null }>)[0]!.reuseItemId =
      '99999999-9999-4999-8999-999999999999';
    await expect(service.approve(user as never, plan)).rejects.toMatchObject({
      response: { code: 'ai_plan_unusable', statusCode: 400 },
    });
    expect(items.create).not.toHaveBeenCalled();
  });

  it('checks an edited style again and keeps one color with a note', async () => {
    const { service, user, created } = setup();
    const { plan } = await previewPlan(service, user, 'x');
    ((plan.map as { layers: Array<{ renderer: unknown }> }).layers)[0]!.renderer = {
      kind: 'class-breaks',
      field: 'name',
    };
    const result = await service.approve(user as never, plan);
    const map = created.find((item) => item.type === 'map')!.data as MapData;
    expect(map.layers[0]!.renderer).toEqual({ kind: 'simple' });
    expect(result.notDone.some((note) => note.source === 'server' && /not a number/.test(note.text))).toBe(
      true,
    );
  });

  it('is refused for a person who cannot publish', async () => {
    const { service, user, items } = setup({ canPublish: false });
    await expect(service.approve(user as never, { layers: [] })).rejects.toThrow(/contributor or admin/);
    expect(items.create).not.toHaveBeenCalled();
  });

  it('refuses a plan that is too large', async () => {
    const { service, user, items } = setup();
    await expect(
      service.approve(user as never, { summary: 'x'.repeat(70_000) }),
    ).rejects.toThrow(/too large/);
    expect(items.create).not.toHaveBeenCalled();
  });

  it('refuses a plan with nothing to create', async () => {
    const { service, user, items } = setup();
    await expect(service.approve(user as never, { version: PLAN_VERSION, summary: 'nothing' })).rejects.toMatchObject({
      response: { code: 'ai_plan_unusable' },
    });
    expect(items.create).not.toHaveBeenCalled();
  });

  it('does not take a plan that is not an object as a plan', async () => {
    const { service, user, items } = setup();
    await expect(service.approve(user as never, 'hello')).rejects.toMatchObject({
      response: { code: 'ai_plan_unusable' },
    });
    expect(items.create).not.toHaveBeenCalled();
  });
});

const QUESTIONS_ANSWER = JSON.stringify({
  questions: [
    { text: 'Which field holds the height?', choices: ['height', 'storeys'] },
    { text: 'Who is the app for?' },
  ],
});

describe('AiBuildService clarifying questions', () => {
  it('returns questions, creates nothing, and spends one use', async () => {
    const { service, user, items, client, quota } = setup({ answer: QUESTIONS_ANSWER });
    const out = await service.preview(user as never, 'make something');
    expect(out.kind).toBe('questions');
    if (out.kind !== 'questions') return;
    expect(out.questions.map((q) => q.id)).toEqual(['q1', 'q2']);
    expect(out.questions[0]!.choices).toEqual(['height', 'storeys']);
    expect(out.questions[1]!.choices).toEqual([]);
    expect(items.create).not.toHaveBeenCalled();
    expect(client.complete).toHaveBeenCalledTimes(1);
    expect(quota.consume).toHaveBeenCalledTimes(1);
  });

  it('does not ask again once answers are given, and sends them to the model', async () => {
    const { service, user, client } = setup();
    const out = await service.preview(user as never, 'make something', [
      { question: 'Which field holds the height?', answer: 'height' },
    ]);
    expect(out.kind).toBe('plan');
    const calls = client.complete.mock.calls as unknown as Array<[{ user?: string; system?: string }]>;
    const sent = JSON.stringify(calls[0]);
    expect(sent).toContain('Which field holds the height?');
    expect(sent).toContain('Do not ask any questions');
  });

  it('caps the answers it sends to the model', async () => {
    const { service, user, client } = setup();
    await service.preview(user as never, 'x', [
      { question: 'a', answer: 'z'.repeat(1000) },
    ]);
    const sent = JSON.stringify(client.complete.mock.calls[0]);
    expect(sent).not.toContain('z'.repeat(301));
  });
});

describe('AiBuildService.approve checks', () => {
  it('refuses a plan from another version', async () => {
    const { service, user, items } = setup();
    const { plan } = await previewPlan(service, user, 'x');
    (plan as { version: number }).version = PLAN_VERSION + 1;
    await expect(service.approve(user as never, plan)).rejects.toMatchObject({
      response: { code: 'ai_plan_version', statusCode: 400 },
    });
    expect(items.create).not.toHaveBeenCalled();
  });

  it('refuses a plan with no version', async () => {
    const { service, user } = setup();
    const { plan } = await previewPlan(service, user, 'x');
    delete (plan as { version?: number }).version;
    await expect(service.approve(user as never, plan)).rejects.toMatchObject({
      response: { code: 'ai_plan_version' },
    });
  });

  it('finds a reused layer by direct access, not by recent list', async () => {
    const { service, user, items } = setup();
    const { plan } = await previewPlan(service, user, 'x');
    // The recent list no longer holds the layer; direct access still allows it.
    items.list.mockResolvedValue([]);
    await expect(service.approve(user as never, plan)).resolves.toBeDefined();
  });

  it('refuses a layer from another org', async () => {
    const { service, user, items } = setup();
    const { plan } = await previewPlan(service, user, 'x');
    const real = items.get.getMockImplementation()!;
    items.get.mockImplementation(async (u: unknown, id: string) => ({
      ...(await real(u, id)),
      orgId: 'other',
    }));
    await expect(service.approve(user as never, plan)).rejects.toMatchObject({
      response: { code: 'ai_plan_unusable' },
    });
  });
});

describe('AiBuildService questions edge cases', () => {
  it('the one-step build never invites questions', async () => {
    const { service, user, client } = setup();
    await service.build(user as never, 'x');
    const sent = JSON.stringify(client.complete.mock.calls[0]);
    expect(sent).not.toContain('"questions"');
    expect(sent).toContain('Do not ask any questions');
  });

  it('blank answers still end the questions', async () => {
    const { service, user, client } = setup();
    await service.preview(user as never, 'x', [{ question: 'q', answer: '   ' }]);
    const sent = JSON.stringify(client.complete.mock.calls[0]);
    expect(sent).toContain('Do not ask any questions');
  });
});
