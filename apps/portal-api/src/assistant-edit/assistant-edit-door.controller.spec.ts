// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { AssistantEditDoorController, MAX_OPEN_PLANS, MAX_PLANS_PER_HOUR } from './assistant-edit-door.controller.js';

const call = { id: 'u1', orgId: 'o1', authKind: 'mcp_call', mcpGrant: { id: 'g1', client: 'Claude' } } as unknown as AuthUser;
const ITEM = '26000000-0000-4000-8000-000000000001';

function make(counts: { open?: number; hour?: number } = {}) {
  const edits = {
    plan: jest.fn(async () => ({ batchId: 'b1', kind: 'update_rows', status: 'planned', rowsTotal: 2, operation: { secret: 'x' } })),
    getForGrant: jest.fn(async () => ({ batchId: 'b1', status: 'queued', operation: { a: 1 } })),
  };
  let n = 0;
  const prisma = { assistantEditBatch: { count: jest.fn(async () => (n++ === 0 ? (counts.open ?? 0) : (counts.hour ?? 0))) } };
  const audit = { record: jest.fn(async () => undefined) };
  return { c: new AssistantEditDoorController(edits as never, prisma as never, audit as never), edits, audit, prisma };
}
const dto = (operation: Record<string, unknown>) => ({ itemId: ITEM, layerKey: 'l1', operation });

describe('edit door', () => {
  it('plans for the connection, hands back no operation, and says nothing was changed', async () => {
    const m = make();
    const out = await m.c.plan(call, { ...dto({ kind: 'update_rows', ids: [], set: {} }), requestId: 'r1' });
    expect(m.edits.plan).toHaveBeenCalledWith(call, expect.objectContaining({ grantId: 'g1', clientLabel: 'Claude', requestId: 'r1' }));
    expect(out).not.toHaveProperty('operation');
    expect(out.next).toMatch(/Nothing has been changed/);
    expect(m.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'assistant.edit_plan', outcome: 'succeeded' }));
  });
  it('counts a plan nobody approved only until it expires', async () => {
    const m = make();
    await m.c.plan(call, dto({ kind: 'update_rows', ids: [], set: {} }));
    const where = (m.prisma.assistantEditBatch.count as jest.Mock).mock.calls[0][0].where;
    const waiting = where.OR.find((c: { status: { in: string[] } }) => c.status.in.includes('planned'));
    expect(waiting.expiresAt.gt).toBeInstanceOf(Date);
    expect(where.OR.find((c: { status: { in: string[] } }) => c.status.in.includes('running'))).not.toHaveProperty('expiresAt');
  });
  it('lets only a couple of plan scans per org run at once', async () => {
    const m = make();
    const releases: Array<() => void> = [];
    m.edits.plan.mockImplementation(() => new Promise((r) => { releases.push(() => r({ batchId: 'b', kind: 'k', status: 'planned', rowsTotal: 0 } as never)); }) as never);
    const a = m.c.plan(call, dto({ kind: 'add_field' }));
    const b = m.c.plan(call, dto({ kind: 'add_field' }));
    await new Promise((r) => setImmediate(r));
    await expect(m.c.plan(call, dto({ kind: 'add_field' }))).rejects.toThrow(/still being worked out/);
    releases.forEach((f) => f());
    await Promise.allSettled([a, b]);
    m.edits.plan.mockResolvedValue({ batchId: 'b', kind: 'k', status: 'planned', rowsTotal: 0 } as never);
    await expect(m.c.plan(call, dto({ kind: 'add_field' }))).resolves.toBeDefined();
  });
  it('records the connection in the audit entry', async () => {
    const m = make();
    await m.c.plan(call, dto({ kind: 'update_rows', ids: [], set: {} }));
    expect(m.audit.record).toHaveBeenCalledWith(expect.objectContaining({ detail: expect.objectContaining({ grantId: 'g1', client: 'Claude' }) }));
  });
  it('refuses an unknown operation kind', async () => {
    const m = make();
    await expect(m.c.plan(call, dto({ kind: 'drop_layer' }))).rejects.toThrow(/operation.kind/);
    await expect(m.c.plan(call, dto({}))).rejects.toThrow(/operation.kind/);
    expect(m.edits.plan).not.toHaveBeenCalled();
  });
  it('stops a connection that leaves too many plans waiting, or makes too many in an hour', async () => {
    await expect(make({ open: MAX_OPEN_PLANS }).c.plan(call, dto({ kind: 'add_field' }))).rejects.toThrow(/already waiting/);
    await expect(make({ hour: MAX_PLANS_PER_HOUR }).c.plan(call, dto({ kind: 'add_field' }))).rejects.toThrow(/Too many plans/);
  });
  it('is for assistant connections only, on both routes', async () => {
    const m = make();
    const person = { id: 'u1', orgId: 'o1', authKind: 'jwt' } as unknown as AuthUser;
    await expect(m.c.plan(person, dto({ kind: 'add_field' }))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(m.c.status(person, { batchId: ITEM })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('answers status only for the connection, without the operation', async () => {
    const m = make();
    const out = await m.c.status(call, { batchId: ITEM });
    expect(m.edits.getForGrant).toHaveBeenCalledWith(call, 'g1', ITEM);
    expect(out).not.toHaveProperty('operation');
  });
});
