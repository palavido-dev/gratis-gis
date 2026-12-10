// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ITEM_TYPES } from './item-types.js';
import { callTool, describeTools } from './registry.js';
import { REMOTE_EDIT_SAFETY } from './lib.js';
import { REMOTE_EDIT_TOOLS, WRITE_TOOLS, parseSafetyConfig } from './safety.js';
import { ALL_TOOLS } from './tools.js';
import { makeContext, textOf } from './test-helpers.js';

const WRITES_ON = parseSafetyConfig({ GRATIS_MCP_ALLOW_WRITES: '1' });
const READ_ONLY = parseSafetyConfig({});

type Schema = {
  type?: string;
  properties?: Record<string, Schema>;
  items?: Schema;
  enum?: string[];
  required?: string[];
  description?: string;
  $schema?: string;
};

describe('tool registry', () => {
  it('has unique tool names', () => {
    const names = ALL_TOOLS.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
  });

  it('marks write tools exactly as safety.ts lists them', () => {
    const marked = ALL_TOOLS.filter((t) => t.write).map((t) => t.name).sort();
    assert.deepEqual(marked, [...WRITE_TOOLS].sort());
  });

  it('gives every tool a title, a description and complete annotations', () => {
    for (const t of [...describeTools(ALL_TOOLS, WRITES_ON), ...describeTools(ALL_TOOLS, REMOTE_EDIT_SAFETY)]) {
      assert.ok(t.title, `${t.name} title`);
      assert.ok((t.description ?? '').length > 40, `${t.name} description`);
      const a = t.annotations!;
      assert.equal(typeof a.readOnlyHint, 'boolean', `${t.name} readOnlyHint`);
      assert.equal(typeof a.destructiveHint, 'boolean', `${t.name} destructiveHint`);
      assert.equal(typeof a.idempotentHint, 'boolean', `${t.name} idempotentHint`);
      assert.equal(typeof a.openWorldHint, 'boolean', `${t.name} openWorldHint`);
    }
  });

  it('read tools are annotated read-only and write tools are not', () => {
    for (const d of ALL_TOOLS) {
      // The edit tools exist only on a remote connection that was given them.
      const listed = describeTools([d], REMOTE_EDIT_TOOLS.has(d.name) ? REMOTE_EDIT_SAFETY : WRITES_ON)[0]!;
      assert.equal(listed.annotations!.readOnlyHint, !d.write, d.name);
    }
  });

  it('hides write tools from the list unless writes are on', () => {
    const readOnly = describeTools(ALL_TOOLS, READ_ONLY).map((t) => t.name);
    assert.ok(!readOnly.includes('run_tool'));
    assert.ok(!readOnly.includes('create_data_layer_from_geojson'));
    const all = describeTools(ALL_TOOLS, WRITES_ON).map((t) => t.name);
    assert.ok(all.includes('run_tool'));
  });

  it('generates plain object schemas with no $schema key', () => {
    for (const t of describeTools(ALL_TOOLS, WRITES_ON)) {
      const s = t.inputSchema as Schema;
      assert.equal(s.type, 'object', t.name);
      assert.equal(s.$schema, undefined, t.name);
    }
  });

  it('publishes the real shape of nested inputs, not bare objects', () => {
    const osm = describeTools(ALL_TOOLS, READ_ONLY).find((t) => t.name === 'query_osm')!;
    const props = (osm.inputSchema as Schema).properties!;
    assert.deepEqual(props.tagFilters!.items!.required?.sort(), ['key', 'value']);
    assert.deepEqual(
      Object.keys(props.conditions!.items!.properties!).sort(),
      ['distanceMeters', 'presetId', 'tagFilters'],
    );
    assert.deepEqual(
      Object.keys(props.negations!.items!.properties!).sort(),
      ['distanceMeters', 'presetId'],
    );
  });

  it('offers every item type, including the ones the old list lacked', () => {
    const list = describeTools(ALL_TOOLS, READ_ONLY).find((t) => t.name === 'list_items')!;
    const type = (list.inputSchema as Schema).properties!.type!;
    assert.deepEqual(type.enum, [...ITEM_TYPES]);
    assert.ok(type.enum!.includes('point_cloud'));
    assert.match(type.description ?? '', /legacy/);
  });

  it('returns a readable error for bad arguments', async () => {
    const { ctx } = makeContext({});
    const r = await callTool(ALL_TOOLS, ctx, 'get_item', { id: 'not-a-uuid' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Invalid arguments for get_item/);
    assert.match(textOf(r), /- id:/);
  });

  it('refuses an unknown tool and a hidden write tool', async () => {
    const { ctx } = makeContext({});
    const unknown = await callTool(ALL_TOOLS, ctx, 'nope', {});
    assert.match(textOf(unknown), /Unknown tool: nope/);
    const write = await callTool(ALL_TOOLS, ctx, 'run_tool', {
      toolId: '11111111-1111-4111-8111-111111111111',
    });
    assert.equal(write.isError, true);
    assert.match(textOf(write), /read-only/);
  });
});
