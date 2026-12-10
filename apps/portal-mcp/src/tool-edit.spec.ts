// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { callTool } from './registry.js';
import { REMOTE_CREATE_SAFETY, REMOTE_EDIT_SAFETY } from './lib.js';
import { makeContext, textOf } from './test-helpers.js';
import { EDIT_TOOLS, planCalculateField, planDeleteRows, planUpdateRows } from './tool-edit.js';

const ITEM = '11111111-1111-4111-8111-111111111111';
const ROW = '22222222-2222-4222-8222-222222222222';

describe('edit planning tools', () => {
  it('post the operation to the edit door and give back a portal link to approve', async () => {
    const { ctx, calls } = makeContext({ 'POST /api/assistant-edit-door/plan': { body: { batchId: 'b1', status: 'planned' } } }, { webBaseUrl: 'https://p.example' });
    const out = await callTool(EDIT_TOOLS, { portal: ctx.portal, safety: REMOTE_EDIT_SAFETY }, 'plan_calculate_field', {
      itemId: ITEM,
      layerKey: 'l1',
      field: 'depth_m',
      expression: '{{depth_ft}} * 0.3048',
      outputType: 'number',
      requestId: 'r1',
    });
    assert.equal(out.isError, undefined);
    assert.equal(calls[0]!.path, '/api/assistant-edit-door/plan');
    assert.deepEqual(calls[0]!.body, {
      itemId: ITEM,
      layerKey: 'l1',
      operation: { kind: 'calculate_field', field: 'depth_m', expression: '{{depth_ft}} * 0.3048', outputType: 'number' },
      requestId: 'r1',
    });
    assert.match(textOf(out as never), /\/assistant\/edits\/b1/);
  });
  it('are refused on a connection that may only create, with nothing sent', async () => {
    const { ctx, calls } = makeContext({});
    const out = await callTool(EDIT_TOOLS, { portal: ctx.portal, safety: REMOTE_CREATE_SAFETY }, 'plan_update_rows', {
      itemId: ITEM,
      layerKey: 'l1',
      ids: [ROW],
      set: { a: 1 },
    });
    assert.equal(out.isError, true);
    assert.equal(calls.length, 0);
  });
  it('are refused by the local server even with writes on', async () => {
    const { ctx, calls } = makeContext({}, { env: { GRATIS_MCP_ALLOW_WRITES: '1' } });
    const out = await callTool(EDIT_TOOLS, ctx, 'plan_delete_rows', { itemId: ITEM, layerKey: 'l1', ids: [ROW] });
    assert.equal(out.isError, true);
    assert.equal(calls.length, 0);
  });
  it('mark only the delete plan as destructive, and none as read only', () => {
    for (const t of EDIT_TOOLS) assert.equal(t.annotations.readOnlyHint, false, t.name);
    assert.equal(planDeleteRows.annotations.destructiveHint, true);
    assert.equal(planUpdateRows.annotations.destructiveHint, false);
    assert.equal(planCalculateField.annotations.destructiveHint, false);
  });
  it('status goes to the edit door too', async () => {
    const { ctx, calls } = makeContext({ 'POST /api/assistant-edit-door/status': { body: { status: 'running' } } });
    const out = await callTool(EDIT_TOOLS, { portal: ctx.portal, safety: REMOTE_EDIT_SAFETY }, 'get_edit_status', { batchId: ROW });
    assert.equal(out.isError, undefined);
    assert.equal(calls[0]!.path, '/api/assistant-edit-door/status');
  });
});
