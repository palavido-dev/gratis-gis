// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Which call credential may do what: a read credential is GET on a readable
// route, a create credential is POST on a create-door route and only when
// the grant has the scope and the org switch is on. Every other pairing is refused.

import { ForbiddenException, UnauthorizedException } from '@nestjs/common';

import { McpCallCredentialService } from './mcp-call-credential.service.js';

const IDS = { grantId: 'g1', userId: 'u1', orgId: 'o1' };
const HOST = 'a.example';

function make(opts: { scopes?: string[]; mcpEnabled?: boolean; createEnabled?: boolean; editEnabled?: boolean; host?: string } = {}) {
  const prisma = {
    oauthGrant: {
      findFirst: async () => ({
        hostname: opts.host ?? HOST,
        scopes: opts.scopes ?? ['mcp:read'],
        client: { name: 'x', redirectUris: ['https://claude.ai/api/mcp/auth_callback'] },
      }),
    },
    organization: {
      findFirst: async () => ({ mcpEnabled: opts.mcpEnabled ?? true, assistantCreateEnabled: opts.createEnabled ?? false, assistantEditEnabled: opts.editEnabled ?? false }),
    },
    user: {
      findFirst: async () => ({ deletedAt: null, disabledAt: null, autoDisableAt: null, orgRole: 'member' }),
    },
  };
  const authSync = { principalForUserId: async () => ({ id: 'u1', orgId: 'o1', groupIds: [] }) };
  const cfg = { get: (_k: string, d: string) => d };
  return new McpCallCredentialService(prisma as never, authSync as never, cfg as never);
}

const readCall = { routeAllowed: true, method: 'GET', host: HOST };
const editCall = { routeAllowed: false, routeCap: 'edit' as const, method: 'POST', host: HOST };
const createCall = { routeAllowed: false, routeCap: 'create' as const, method: 'POST', host: HOST };

describe('assistant call credential service', () => {
  it('keeps a read credential to GET on readable routes', async () => {
    const s = make();
    const t = s.mint({ ...IDS, cap: 'read' });
    await expect(s.resolve(t, readCall)).resolves.toMatchObject({ authKind: 'mcp_call' });
    await expect(s.resolve(t, { ...readCall, method: 'POST' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.resolve(t, { ...readCall, routeAllowed: false })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.resolve(t, createCall)).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('treats a credential minted without a cap as read', async () => {
    const s = make();
    await expect(s.resolve(s.mint(IDS), createCall)).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('lets a create credential reach the create door when scope and switch are both on', async () => {
    const s = make({ scopes: ['mcp:read', 'mcp:create'], createEnabled: true });
    const t = s.mint({ ...IDS, cap: 'create' });
    const user = await s.resolve(t, createCall);
    expect(user.mcpGrant).toEqual({ id: 'g1', client: 'Claude' });
  });
  it('refuses a create credential on a read route, a GET, or an unmarked route', async () => {
    const s = make({ scopes: ['mcp:read', 'mcp:create'], createEnabled: true });
    const t = s.mint({ ...IDS, cap: 'create' });
    await expect(s.resolve(t, readCall)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.resolve(t, { ...createCall, method: 'GET' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.resolve(t, { ...createCall, routeCap: undefined })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('refuses create when the org switch is off, even for a grant with the scope', async () => {
    const s = make({ scopes: ['mcp:read', 'mcp:create'], createEnabled: false });
    await expect(s.resolve(s.mint({ ...IDS, cap: 'create' }), createCall)).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('refuses create when assistants are off for the org altogether', async () => {
    const s = make({ scopes: ['mcp:read', 'mcp:create'], createEnabled: true, mcpEnabled: false });
    await expect(s.resolve(s.mint({ ...IDS, cap: 'create' }), createCall)).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('refuses create when the person never allowed it (no scope on the grant)', async () => {
    const s = make({ scopes: ['mcp:read'], createEnabled: true });
    await expect(s.resolve(s.mint({ ...IDS, cap: 'create' }), createCall)).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('requires the route to name the same cap as the credential', async () => {
    const s = make({ scopes: ['mcp:read', 'mcp:create'], createEnabled: true });
    const t = s.mint({ ...IDS, cap: 'create' });
    // a route of some other cap (a future edit marker) is not a create route
    await expect(s.resolve(t, { ...createCall, routeCap: 'edit' as never })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('lets an edit credential reach the edit door only when scope and the edit switch are both on', async () => {
    const on = make({ scopes: ['mcp:read', 'mcp:edit'], editEnabled: true });
    await expect(on.resolve(on.mint({ ...IDS, cap: 'edit' }), editCall)).resolves.toMatchObject({ authKind: 'mcp_call' });
    const noSwitch = make({ scopes: ['mcp:read', 'mcp:edit'], editEnabled: false });
    await expect(noSwitch.resolve(noSwitch.mint({ ...IDS, cap: 'edit' }), editCall)).rejects.toBeInstanceOf(ForbiddenException);
    const noScope = make({ scopes: ['mcp:read'], editEnabled: true });
    await expect(noScope.resolve(noScope.mint({ ...IDS, cap: 'edit' }), editCall)).rejects.toBeInstanceOf(ForbiddenException);
    const assistantsOff = make({ scopes: ['mcp:read', 'mcp:edit'], editEnabled: true, mcpEnabled: false });
    await expect(assistantsOff.resolve(assistantsOff.mint({ ...IDS, cap: 'edit' }), editCall)).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('keeps the create and edit credentials apart, in both directions', async () => {
    const s = make({ scopes: ['mcp:read', 'mcp:create', 'mcp:edit'], createEnabled: true, editEnabled: true });
    await expect(s.resolve(s.mint({ ...IDS, cap: 'edit' }), createCall)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.resolve(s.mint({ ...IDS, cap: 'create' }), editCall)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.resolve(s.mint({ ...IDS, cap: 'edit' }), readCall)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.resolve(s.mint({ ...IDS, cap: 'edit' }), { ...editCall, method: 'GET' })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('refuses a credential used at another address', async () => {
    const s = make({ scopes: ['mcp:read', 'mcp:create'], createEnabled: true, host: 'other.example' });
    await expect(s.resolve(s.mint({ ...IDS, cap: 'create' }), createCall)).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
