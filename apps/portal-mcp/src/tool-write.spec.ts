// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { callTool } from './registry.js';
import { REMOTE_CREATE_SAFETY } from './lib.js';
import { makeContext } from './test-helpers.js';
import { saveOsmQueryAsLayer } from './tool-write.js';

const ARGS = {
  title: 'Cafes',
  query: { bbox: [-77.1, 38.8, -77.0, 38.9], presetIds: ['amenity/cafe'] },
};

describe('save_osm_query_as_layer', () => {
  it('goes to the create door on a remote connection, carrying the extra fields', async () => {
    const { ctx, calls } = makeContext({ 'POST /api/assistant-create/layers/osm': { body: { itemId: 'i1', private: true } } });
    const folderId = '11111111-1111-4111-8111-111111111111';
    const g = '22222222-2222-4222-8222-222222222222';
    const out = await callTool([saveOsmQueryAsLayer], { portal: ctx.portal, safety: REMOTE_CREATE_SAFETY }, 'save_osm_query_as_layer', {
      ...ARGS,
      folderId,
      shareWithGroups: [g],
      dryRun: true,
      requestId: 'r1',
    });
    assert.equal(out.isError, undefined);
    assert.equal(calls[0]!.path, '/api/assistant-create/layers/osm');
    assert.deepEqual((calls[0]!.body as Record<string, unknown>).shareWithGroups, [g]);
    assert.equal((calls[0]!.body as Record<string, unknown>).dryRun, true);
    assert.equal((calls[0]!.body as Record<string, unknown>).requestId, 'r1');
  });
  it('is refused on a read-only remote connection, with nothing sent', async () => {
    const { ctx, calls } = makeContext({});
    const readOnly = { remote: true, writesEnabled: false, maxAccess: 'private' as const, warnings: [] };
    const out = await callTool([saveOsmQueryAsLayer], { portal: ctx.portal, safety: readOnly }, 'save_osm_query_as_layer', ARGS);
    assert.equal(out.isError, true);
    assert.equal(calls.length, 0);
  });
  it('keeps the plain route, without the door fields, for the local server', async () => {
    const { ctx, calls } = makeContext({ 'POST /api/osm/save-as-data-layer': { body: { itemId: 'i1' } } }, { env: { GRATIS_MCP_ALLOW_WRITES: '1' } });
    await callTool([saveOsmQueryAsLayer], ctx, 'save_osm_query_as_layer', { ...ARGS, dryRun: true, requestId: 'r' });
    assert.equal(calls[0]!.path, '/api/osm/save-as-data-layer');
    assert.equal('dryRun' in (calls[0]!.body as object), false);
  });
});
