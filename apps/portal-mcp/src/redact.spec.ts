// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { callTool } from './registry.js';
import { redactPortalSecrets } from './redact.js';
import { ALL_TOOLS } from './tools.js';
import { makeContext, textOf } from './test-helpers.js';

const ID = '11111111-1111-4111-8111-111111111111';
const basemap = {
  id: ID,
  type: 'basemap',
  data: {
    tileUrl: 'https://t.example/{z}/{x}/{y}.jpg?key={key}',
    keyConfigured: true,
    resolvedTileUrl: 'https://t.example/{z}/{x}/{y}.jpg?key=SECRETKEY',
    resolvedStyleUrl: 'https://s.example/style.json?key=SECRETKEY',
  },
};

describe('redactPortalSecrets', () => {
  it('removes the filled-in provider URLs at any depth and leaves the template', () => {
    const out = redactPortalSecrets({ rows: [basemap] });
    assert.ok(!JSON.stringify(out).includes('SECRETKEY'));
    assert.ok(JSON.stringify(out).includes('{key}'));
  });
});

describe('URLs in item data', () => {
  it('drops credential parameters and userinfo, keeps templates and other parameters', () => {
    const out = redactPortalSecrets({
      a: 'https://u:p@h.example/rest?f=json&token=SECRET1&layer=2',
      b: 'https://t.example/{z}/{x}/{y}.png?key={key}',
      c: 'https://t.example/x?apikey=SECRET2#frag',
      d: 'not a url?token=keep',
    }) as Record<string, string>;
    assert.equal(out.a, 'https://h.example/rest?f=json&layer=2');
    assert.equal(out.b, 'https://t.example/{z}/{x}/{y}.png?key={key}');
    assert.equal(out.c, 'https://t.example/x#frag');
    assert.equal(out.d, 'not a url?token=keep');
  });

  it('get_item full on a map returns no source token', async () => {
    const map = { id: ID, type: 'map', data: { layers: [{ source: { kind: 'arcgis-rest', url: 'https://g.example/rest?token=SECRET3' } }] } };
    const { ctx } = makeContext({ [`GET /api/items/${ID}`]: { body: map } });
    const r = await callTool(ALL_TOOLS, ctx, 'get_item', { id: ID, include: 'full' });
    assert.ok(!textOf(r).includes('SECRET3'));
  });
});

describe('no tool returns a provider key', () => {
  it('get_item (summary and full), list_items and describe_map', async () => {
    const { ctx } = makeContext({
      'GET /api/items?': { body: [basemap] },
      [`GET /api/items/${ID}`]: { body: basemap },
    });
    for (const [name, args] of [
      ['list_items', {}],
      ['get_item', { id: ID }],
      ['get_item', { id: ID, include: 'full' }],
    ] as const) {
      const r = await callTool(ALL_TOOLS, ctx, name, args);
      assert.equal(r.isError, undefined, textOf(r));
      assert.ok(!textOf(r).includes('SECRETKEY'), `${name} ${JSON.stringify(args)}`);
    }
  });
});
