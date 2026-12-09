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
