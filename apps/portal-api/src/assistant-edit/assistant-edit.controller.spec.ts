// SPDX-License-Identifier: AGPL-3.0-or-later
import { MCP_CAPABILITY_KEY, MCP_READABLE_KEY } from '../auth/mcp-decorators.js';
import { IS_PUBLIC_KEY } from '../auth/public.decorator.js';
import { AssistantEditController } from './assistant-edit.controller.js';

describe('assistant edit portal routes', () => {
  it('are for signed-in people only: no assistant credential, no public access', () => {
    const proto = AssistantEditController.prototype as unknown as Record<string, unknown>;
    const names = Object.getOwnPropertyNames(proto).filter((n) => n !== 'constructor' && n !== 'record' && n !== 'audited');
    expect(names.sort()).toEqual(['approve', 'cancel', 'get', 'list', 'undo']);
    for (const name of names) {
      const handler = proto[name] as object;
      expect(Reflect.getMetadata(MCP_CAPABILITY_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(MCP_READABLE_KEY, handler)).toBeUndefined();
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
    }
  });
});

describe('assistant edit approvals need a portal sign-in', () => {
  const make = () => {
    const edits = {
      approve: jest.fn().mockResolvedValue({}),
      get: jest.fn().mockResolvedValue({ summary: { confirmRequired: false } }),
      cancel: jest.fn(),
      undo: jest.fn(),
    };
    const audit = { record: jest.fn().mockResolvedValue(undefined) };
    return { c: new AssistantEditController(edits as never, audit as never), edits };
  };
  const ID = '11111111-1111-4111-8111-111111111111';

  it('refuses a personal API key', async () => {
    const { c, edits } = make();
    const me = { id: 'u', orgId: 'o', authKind: 'api_key' } as never;
    await expect(c.approve(me, ID, { planHash: 'h' })).rejects.toThrow();
    await expect(c.cancel(me, ID)).rejects.toThrow();
    await expect(c.undo(me, ID)).rejects.toThrow();
    expect(edits.approve).not.toHaveBeenCalled();
  });

  it('lets a portal sign-in through', async () => {
    const { c, edits } = make();
    await c.approve({ id: 'u', orgId: 'o', authKind: 'jwt' } as never, ID, { planHash: 'h' });
    expect(edits.approve).toHaveBeenCalled();
  });

  it('refuses a plan that needs a tick until it is confirmed, and takes it once ticked', async () => {
    const { c, edits } = make();
    edits.get.mockResolvedValue({ summary: { confirmRequired: true } });
    const me = { id: 'u', orgId: 'o', authKind: 'jwt' } as never;
    await expect(c.approve(me, ID, { planHash: 'h' })).rejects.toThrow(/Confirm/);
    expect(edits.approve).not.toHaveBeenCalled();
    await c.approve(me, ID, { planHash: 'h', confirmed: true });
    expect(edits.approve).toHaveBeenCalledWith(me, ID, 'h');
  });
});
