// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException, NotFoundException } from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { OauthConsentController } from './oauth-consent.controller.js';

const CTX = { orgId: 'org-a', hostname: 'a.example', issuer: 'https://a.example' };
const person = (patch: Partial<AuthUser> = {}) =>
  ({ id: 'u1', orgId: 'org-a', orgRole: 'contributor', email: 'u@example.test', authKind: 'jwt', ...patch }) as AuthUser;

function make(ctx: typeof CTX | null = CTX) {
  const oauth = {
    ctxFor: jest.fn(async () => ctx),
    enabled: jest.fn(async () => true),
    createEnabled: jest.fn(async () => true),
    setCreateEnabled: jest.fn(async () => undefined),
    editEnabled: jest.fn(async () => true),
    setEditEnabled: jest.fn(async () => undefined),
    consentView: jest.fn(async () => ({ clientName: 'Claude', verified: true, loopbackOnly: false, redirectHosts: ['claude.ai'], scopes: ['mcp:read'] })),
    approve: jest.fn(async () => ({ redirect: 'https://claude.ai/cb?code=x' })),
    deny: jest.fn(async () => ({ redirect: 'https://claude.ai/cb?error=access_denied' })),
    listConnections: jest.fn(async () => []),
    connectorUrl: jest.fn(() => 'https://a.example/mcp'),
  };
  const audit = { record: jest.fn(async () => undefined) };
  const notifications = { notify: jest.fn(async () => undefined) };
  const c = new OauthConsentController(oauth as never, audit as never, notifications as never, { policyFor: async () => null } as never);
  return { c, oauth, audit, notifications };
}
const req = {} as never;

describe('OauthConsentController', () => {
  it('only a person signed in the usual way, of this org, and not a guest, may connect or manage', async () => {
    const m = make();
    for (const me of [person({ authKind: 'api_key' }), person({ authKind: 'print_read' }), person({ authKind: 'esri_token' }), person({ orgRole: 'guest' }), person({ orgId: 'org-b' })]) {
      await expect(m.c.consent(req, me, { request: 'r', decision: 'approve' })).rejects.toBeInstanceOf(ForbiddenException);
      await expect(m.c.mine(req, me)).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(m.oauth.approve).not.toHaveBeenCalled();
    await expect(m.c.mine(req, person({ authKind: 'custom_session' }))).resolves.toEqual([]);
  });
  it('refuses to approve a connection from a password session while provider-only sign-in is on', async () => {
    const m = make();
    const policy = { alias: 'entra', breakGlassUserId: 'u1', allowedIps: [], source: 'org' };
    const c = new OauthConsentController(m.oauth as never, m.audit as never, m.notifications as never, { policyFor: async () => policy } as never);
    await expect(c.consent(req, person({ signedInVia: null } as never), { request: 'r', decision: 'approve' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(m.oauth.approve).not.toHaveBeenCalled();
    await expect(c.consent(req, person({ signedInVia: 'entra' } as never), { request: 'r', decision: 'approve' })).resolves.toBeDefined();
    // Saying no is always allowed.
    await expect(c.consent(req, person({ signedInVia: null } as never), { request: 'r', decision: 'deny' })).resolves.toBeDefined();
  });
  it('shows the connector address only to a person signed in the usual way', async () => {
    const m = make();
    await expect(m.c.connector(req, person({ authKind: 'api_key' }))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(m.c.connector(req, person())).resolves.toMatchObject({ enabled: true, url: 'https://a.example/mcp' });
  });
  it('answers 404 where this address offers nothing', async () => {
    const m = make(null);
    await expect(m.c.mine(req, person())).rejects.toBeInstanceOf(NotFoundException);
  });
  it('approving records the event and tells the person; denying does neither', async () => {
    const m = make();
    await m.c.consent(req, person(), { request: 'r', decision: 'approve' });
    expect(m.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'assistant.connect', orgId: 'org-a' }));
    expect(m.notifications.notify).toHaveBeenCalledWith('u1', 'assistant_connected', expect.objectContaining({ clientName: 'Claude', verified: true }));
    m.audit.record.mockClear();
    m.notifications.notify.mockClear();
    await m.c.consent(req, person(), { request: 'r', decision: 'deny' });
    expect(m.audit.record).not.toHaveBeenCalled();
    expect(m.notifications.notify).not.toHaveBeenCalled();
  });
  it('passes the create scope only when the person ticked it', async () => {
    const m = make();
    m.oauth.consentView.mockResolvedValue({ clientName: 'Claude', verified: true, loopbackOnly: false, redirectHosts: ['claude.ai'], scopes: ['mcp:read', 'mcp:create'] } as never);
    await m.c.consent(req, person(), { request: 'r', decision: 'approve' });
    expect(m.oauth.approve).toHaveBeenLastCalledWith(CTX, expect.anything(), 'r', ['mcp:read']);
    await m.c.consent(req, person(), { request: 'r', decision: 'approve', allowCreate: true });
    expect(m.oauth.approve).toHaveBeenLastCalledWith(CTX, expect.anything(), 'r', ['mcp:read', 'mcp:create']);
  });
  it('grants the edit scope only when the client asked and the person ticked it', async () => {
    const m = make();
    m.oauth.consentView.mockResolvedValue({ clientName: 'Claude', verified: true, loopbackOnly: false, redirectHosts: ['claude.ai'], scopes: ['mcp:read', 'mcp:edit'] } as never);
    await m.c.consent(req, person(), { request: 'r', decision: 'approve' });
    expect(m.oauth.approve).toHaveBeenLastCalledWith(CTX, expect.anything(), 'r', ['mcp:read']);
    await m.c.consent(req, person(), { request: 'r', decision: 'approve', allowEdit: true });
    expect(m.oauth.approve).toHaveBeenLastCalledWith(CTX, expect.anything(), 'r', ['mcp:read', 'mcp:edit']);
    // ticking create does not give edit
    await m.c.consent(req, person(), { request: 'r', decision: 'approve', allowCreate: true });
    expect(m.oauth.approve).toHaveBeenLastCalledWith(CTX, expect.anything(), 'r', ['mcp:read']);
  });
  it('lets an admin switch editing on only while assistants are on, and records it', async () => {
    const m = make();
    await expect(m.c.editSetting(req, person({ orgRole: 'admin' }), { enabled: true })).resolves.toEqual({ editEnabled: true });
    expect(m.oauth.setEditEnabled).toHaveBeenCalledWith(CTX, true);
    expect(m.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'assistant.edit_setting' }));
    m.oauth.enabled.mockResolvedValue(false);
    await expect(m.c.editSetting(req, person({ orgRole: 'admin' }), { enabled: true })).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('lets an admin switch creating on only while assistants are on, and records it', async () => {
    const m = make();
    await expect(m.c.createSetting(req, person({ orgRole: 'admin' }), { enabled: true })).resolves.toEqual({ createEnabled: true });
    expect(m.oauth.setCreateEnabled).toHaveBeenCalledWith(CTX, true);
    expect(m.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'assistant.create_setting' }));
    m.oauth.enabled.mockResolvedValue(false);
    await expect(m.c.createSetting(req, person({ orgRole: 'admin' }), { enabled: true })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(m.c.createSetting(req, person({ orgRole: 'admin', authKind: 'api_key' }), { enabled: false })).rejects.toBeInstanceOf(ForbiddenException);
  });
});
