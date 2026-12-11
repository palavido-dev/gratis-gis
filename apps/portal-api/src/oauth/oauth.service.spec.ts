// SPDX-License-Identifier: AGPL-3.0-or-later
import { randomUUID } from 'node:crypto';

import { REFRESH_GRACE_S, mintHandle, s256 } from './oauth-core.js';
import { OauthError, OauthPageError, OauthService, type OauthCtx } from './oauth.service.js';

type Row = Record<string, any>;

/** A very small in-memory stand-in for the Prisma delegates the service uses. */
function table(name: string, db: Record<string, Row[]>, rels: Record<string, string>) {
  const rows = () => db[name]!;
  // Nothing may lean on row-level security alone: every read, update and
  // delete names the org (or, for the org row, its id).
  const scoped = (where: Row | undefined) => {
    const ok = name === 'organization' ? typeof where?.id === 'string' : typeof where?.orgId === 'string';
    if (!ok) throw new Error(`${name} was queried without an org filter: ${JSON.stringify(where)}`);
  };
  const match = (row: Row, where: Row = {}): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
        if ('none' in v) return !db[k === 'grants' ? 'oauthGrant' : k]!.some((g) => g.clientId === row.id);
        if ('gt' in v) return row[k] > v.gt;
        if ('lt' in v) return row[k] < v.lt;
        if ('in' in v) return v.in.includes(row[k]);
      }
      return row[k] === v;
    });
  const withInclude = (row: Row, include?: Row) => {
    if (!include) return row;
    const out = { ...row };
    for (const k of Object.keys(include)) out[k] = db[rels[k]!]!.find((r) => r.id === row[`${k}Id`]);
    return out;
  };
  return {
    create: async ({ data }: Row) => {
      const row = { id: randomUUID(), createdAt: new Date(), usedAt: null, revokedAt: null, rotatedAt: null, replayedAt: null, lastUsedAt: null, ...data };
      rows().push(row);
      return row;
    },
    findFirst: async ({ where, include }: Row = {}) => {
      scoped(where);
      const r = rows().find((x) => match(x, where));
      return r ? withInclude(r, include) : null;
    },
    findFirstOrThrow: async ({ where }: Row) => {
      scoped(where);
      const r = rows().find((x) => match(x, where));
      if (!r) throw new Error('not found');
      return r;
    },
    findMany: async ({ where, orderBy, include }: Row = {}) => {
      scoped(where);
      const out = rows().filter((x) => match(x, where)).map((x) => withInclude(x, include));
      if (orderBy?.createdAt === 'asc') out.sort((a, b) => a.createdAt - b.createdAt);
      if (orderBy?.createdAt === 'desc') out.sort((a, b) => b.createdAt - a.createdAt);
      return out;
    },
    updateMany: async ({ where, data }: Row) => {
      scoped(where);
      const hit = rows().filter((x) => match(x, where));
      hit.forEach((x) => Object.assign(x, data));
      return { count: hit.length };
    },
    deleteMany: async ({ where }: Row = {}) => {
      scoped(where);
      const keep = rows().filter((x) => !match(x, where));
      const count = rows().length - keep.length;
      db[name] = keep;
      return { count };
    },
  };
}

const ORG = 'org-a';
const HOST = 'acme.gratis.example';
const CTX: OauthCtx = { orgId: ORG, hostname: HOST, issuer: `https://${HOST}` };
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

function make(opts: { enabled?: boolean; create?: boolean } = {}) {
  const db: Record<string, Row[]> = {
    organization: [{ id: ORG, mcpEnabled: opts.enabled ?? true, assistantCreateEnabled: opts.create ?? false }],
    user: [{ id: 'u1', orgId: ORG, orgRole: 'contributor', deletedAt: null, disabledAt: null, autoDisableAt: null }],
    oauthClient: [],
    oauthGrant: [],
    oauthPending: [],
    oauthCode: [],
    oauthToken: [],
  };
  const prisma = {
    organization: table('organization', db, {}),
    user: table('user', db, {}),
    oauthClient: table('oauthClient', db, {}),
    oauthGrant: table('oauthGrant', db, { client: 'oauthClient' }),
    oauthPending: table('oauthPending', db, { client: 'oauthClient' }),
    oauthCode: table('oauthCode', db, { grant: 'oauthGrant' }),
    oauthToken: table('oauthToken', db, { grant: 'oauthGrant' }),
  };
  const svc = new OauthService(prisma as never);
  let t = Date.parse('2026-12-09T12:00:00Z');
  svc.now = () => new Date(t);
  return { svc, db, advance: (s: number) => (t += s * 1000) };
}

const verifier = 'v'.repeat(50);
async function connect(m: ReturnType<typeof make>, ctx = CTX, user = 'u1') {
  const c = await m.svc.register(ctx, { client_name: 'Claude', redirect_uris: [REDIRECT] });
  const parked = await m.svc.startAuthorize(ctx, {
    client_id: c.client_id,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge: s256(verifier),
    code_challenge_method: 'S256',
    state: 'st',
    resource: `${ctx.issuer}/mcp`,
  });
  const { redirect } = await m.svc.approve(ctx, { id: user, orgId: ctx.orgId, orgRole: 'contributor' }, parked.handle, ['mcp:read']);
  const back = new URL(redirect);
  const tokens = await m.svc.token(ctx, {
    grant_type: 'authorization_code',
    code: back.searchParams.get('code'),
    redirect_uri: REDIRECT,
    client_id: c.client_id,
    code_verifier: verifier,
  });
  return { c, back, tokens };
}

describe('registration', () => {
  it('registers a public client and refuses unsafe redirect addresses', async () => {
    const m = make();
    const c = await m.svc.register(CTX, { client_name: 'X', redirect_uris: [REDIRECT] });
    expect(c.token_endpoint_auth_method).toBe('none');
    for (const bad of [['cursor://x/cb'], ['http://evil.example/cb'], [], 'nope']) {
      await expect(m.svc.register(CTX, { redirect_uris: bad })).rejects.toMatchObject({ code: 'invalid_redirect_uri' });
    }
    await expect(m.svc.register(CTX, { redirect_uris: [REDIRECT], token_endpoint_auth_method: 'client_secret_basic' })).rejects.toMatchObject({
      code: 'invalid_client_metadata',
    });
  });
  it('at the cap drops the oldest never-granted client and keeps one with a grant', async () => {
    const m = make();
    const { c: granted } = await connect(m);
    for (let i = 0; i < 205; i++) await m.svc.register(CTX, { redirect_uris: [REDIRECT] });
    expect(m.db.oauthClient!.length - 1).toBeLessThanOrEqual(200);
    expect(m.db.oauthClient!.some((r) => r.id === granted.client_id)).toBe(true);
  });
});

describe('authorize', () => {
  it('is refused as a page error when assistants are off, the client is unknown or the redirect does not match', async () => {
    const off = make({ enabled: false });
    await expect(off.svc.startAuthorize(CTX, {})).rejects.toBeInstanceOf(OauthPageError);
    const m = make();
    const c = await m.svc.register(CTX, { redirect_uris: [REDIRECT] });
    const base = { response_type: 'code', code_challenge: s256(verifier), code_challenge_method: 'S256' };
    await expect(m.svc.startAuthorize(CTX, { ...base, client_id: randomUUID(), redirect_uri: REDIRECT })).rejects.toBeInstanceOf(OauthPageError);
    await expect(m.svc.startAuthorize(CTX, { ...base, client_id: c.client_id, redirect_uri: 'https://evil.example/cb' })).rejects.toBeInstanceOf(OauthPageError);
  });
  it('sends other problems back to the verified redirect, and wants S256, a scope we have and our own resource', async () => {
    const m = make();
    const c = await m.svc.register(CTX, { redirect_uris: [REDIRECT] });
    const ok = { client_id: c.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: s256(verifier), code_challenge_method: 'S256' };
    for (const [patch, code] of [
      [{ code_challenge_method: 'plain' }, 'invalid_request'],
      [{ code_challenge: undefined }, 'invalid_request'],
      [{ response_type: 'token' }, 'unsupported_response_type'],
      [{ scope: 'mcp:write' }, 'invalid_scope'],
      [{ resource: 'https://other.example/mcp' }, 'invalid_target'],
    ] as const) {
      await expect(m.svc.startAuthorize(CTX, { ...ok, ...patch })).rejects.toMatchObject({ code, redirectUri: REDIRECT });
    }
  });
  it('a parked request answers once, only at its own address, and only for a member of this org', async () => {
    const m = make();
    const c = await m.svc.register(CTX, { redirect_uris: [REDIRECT] });
    const p = await m.svc.startAuthorize(CTX, { client_id: c.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: s256(verifier), code_challenge_method: 'S256' });
    const other: OauthCtx = { ...CTX, hostname: 'maps.acme.org', issuer: 'https://maps.acme.org' };
    expect(await m.svc.describePending(other, p.handle)).toBeNull();
    expect(await m.svc.describePending(CTX, p.handle)).not.toBeNull();
    await expect(m.svc.approve(CTX, { id: 'u1', orgId: 'org-b', orgRole: 'admin' }, p.handle, ['mcp:read'])).rejects.toBeInstanceOf(OauthPageError);
    await expect(m.svc.approve(CTX, { id: 'u1', orgId: ORG, orgRole: 'guest' }, p.handle, ['mcp:read'])).rejects.toBeInstanceOf(OauthPageError);
    await m.svc.approve(CTX, { id: 'u1', orgId: ORG, orgRole: 'contributor' }, p.handle, ['mcp:read']);
    await expect(m.svc.approve(CTX, { id: 'u1', orgId: ORG, orgRole: 'contributor' }, p.handle, ['mcp:read'])).rejects.toBeInstanceOf(OauthPageError);
  });
  it('a pending request expires', async () => {
    const m = make();
    const c = await m.svc.register(CTX, { redirect_uris: [REDIRECT] });
    const p = await m.svc.startAuthorize(CTX, { client_id: c.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: s256(verifier), code_challenge_method: 'S256' });
    m.advance(601);
    await expect(m.svc.approve(CTX, { id: 'u1', orgId: ORG, orgRole: 'admin' }, p.handle, ['mcp:read'])).rejects.toBeInstanceOf(OauthPageError);
  });
  it('every authorization answer carries iss, and denial too', async () => {
    const m = make();
    const { back } = await connect(m);
    expect(back.searchParams.get('iss')).toBe(CTX.issuer);
    expect(back.searchParams.get('state')).toBe('st');
    const c = await m.svc.register(CTX, { redirect_uris: [REDIRECT] });
    const p = await m.svc.startAuthorize(CTX, { client_id: c.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: s256(verifier), code_challenge_method: 'S256', state: 'z' });
    const denied = new URL((await m.svc.deny(CTX, p.handle)).redirect);
    expect(denied.searchParams.get('error')).toBe('access_denied');
    expect(denied.searchParams.get('iss')).toBe(CTX.issuer);
  });
});

describe('code exchange', () => {
  it('issues a pair once, stores only hashes, and the access token resolves at its address', async () => {
    const m = make();
    const { tokens } = await connect(m);
    expect(tokens.token_type).toBe('Bearer');
    expect(JSON.stringify(m.db.oauthToken)).not.toContain(tokens.access_token);
    expect(JSON.stringify(m.db.oauthToken)).not.toContain(tokens.refresh_token);
    const who = await m.svc.resolveAccess(CTX, tokens.access_token);
    expect(who).toMatchObject({ userId: 'u1', orgId: ORG, scopes: ['mcp:read'] });
  });
  it('refuses a wrong verifier, wrong redirect, wrong client and a replay (and a replay ends the grant)', async () => {
    const m = make();
    const c = await m.svc.register(CTX, { redirect_uris: [REDIRECT] });
    const start = async () => {
      const p = await m.svc.startAuthorize(CTX, { client_id: c.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: s256(verifier), code_challenge_method: 'S256' });
      const r = await m.svc.approve(CTX, { id: 'u1', orgId: ORG, orgRole: 'admin' }, p.handle, ['mcp:read']);
      return new URL(r.redirect).searchParams.get('code')!;
    };
    const good = (code: string) => ({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: c.client_id, code_verifier: verifier });
    await expect(m.svc.token(CTX, { ...good(await start()), code_verifier: 'w'.repeat(50) })).rejects.toMatchObject({ code: 'invalid_grant' });
    await expect(m.svc.token(CTX, { ...good(await start()), redirect_uri: 'https://claude.ai/other' })).rejects.toMatchObject({ code: 'invalid_grant' });
    const other = await m.svc.register(CTX, { redirect_uris: [REDIRECT] });
    await expect(m.svc.token(CTX, { ...good(await start()), client_id: other.client_id })).rejects.toMatchObject({ code: 'invalid_grant' });
    const code = await start();
    const t = await m.svc.token(CTX, good(code));
    await expect(m.svc.token(CTX, good(code))).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(await m.svc.resolveAccess(CTX, t.access_token)).toBeNull();
  });
  it('a code expires after 60 seconds', async () => {
    const m = make();
    const c = await m.svc.register(CTX, { redirect_uris: [REDIRECT] });
    const p = await m.svc.startAuthorize(CTX, { client_id: c.client_id, redirect_uri: REDIRECT, response_type: 'code', code_challenge: s256(verifier), code_challenge_method: 'S256' });
    const code = new URL((await m.svc.approve(CTX, { id: 'u1', orgId: ORG, orgRole: 'admin' }, p.handle, ['mcp:read'])).redirect).searchParams.get('code')!;
    m.advance(61);
    await expect(
      m.svc.token(CTX, { grant_type: 'authorization_code', code, redirect_uri: REDIRECT, client_id: c.client_id, code_verifier: verifier }),
    ).rejects.toMatchObject({ code: 'invalid_grant' });
  });
  it('is refused while assistants are off, and for unknown grant types', async () => {
    const m = make({ enabled: false });
    await expect(m.svc.token(CTX, { grant_type: 'authorization_code' })).rejects.toBeInstanceOf(OauthError);
    const m2 = make();
    await expect(m2.svc.token(CTX, { grant_type: 'client_credentials' })).rejects.toMatchObject({ code: 'unsupported_grant_type' });
  });
});

describe('isolation: a token works only at its own org and address', () => {
  it('is dead at another address, another org, after expiry, after revoke, and when the person is gone', async () => {
    const m = make();
    const { tokens } = await connect(m);
    const at = (host: string, org = ORG): OauthCtx => ({ orgId: org, hostname: host, issuer: `https://${host}` });
    expect(await m.svc.resolveAccess(CTX, tokens.access_token)).not.toBeNull();
    expect(await m.svc.resolveAccess(at('maps.acme.org'), tokens.access_token)).toBeNull();
    expect(await m.svc.resolveAccess(at(HOST, 'org-b'), tokens.access_token)).toBeNull();
    m.db.user![0]!.disabledAt = new Date();
    expect(await m.svc.resolveAccess(CTX, tokens.access_token)).toBeNull();
    m.db.user![0]!.disabledAt = null;
    m.db.user![0]!.orgRole = 'guest';
    expect(await m.svc.resolveAccess(CTX, tokens.access_token)).toBeNull();
    m.db.user![0]!.orgRole = 'contributor';
    expect(await m.svc.resolveAccess(CTX, tokens.access_token)).not.toBeNull();
    await m.svc.revokeToken(CTX, tokens.refresh_token);
    expect(await m.svc.resolveAccess(CTX, tokens.access_token)).toBeNull();
  });
  it('expires after an hour; a junk or refresh token never resolves', async () => {
    const m = make();
    const { tokens } = await connect(m);
    expect(await m.svc.resolveAccess(CTX, tokens.refresh_token)).toBeNull();
    expect(await m.svc.resolveAccess(CTX, 'ggo_' + 'a'.repeat(43))).toBeNull();
    m.advance(3601);
    expect(await m.svc.resolveAccess(CTX, tokens.access_token)).toBeNull();
  });
  it('a grant made at one address cannot be redeemed or refreshed at another', async () => {
    const m = make();
    const { tokens, c } = await connect(m);
    const elsewhere: OauthCtx = { ...CTX, hostname: 'maps.acme.org', issuer: 'https://maps.acme.org' };
    await expect(m.svc.token(elsewhere, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: c.client_id })).rejects.toMatchObject({ code: 'invalid_grant' });
  });
});

describe('refresh rotation', () => {
  it('rotates, and the old token still answers inside the grace window', async () => {
    const m = make();
    const { tokens, c } = await connect(m);
    const req = (t: string) => ({ grant_type: 'refresh_token', refresh_token: t, client_id: c.client_id });
    const first = await m.svc.token(CTX, req(tokens.refresh_token));
    expect(first.refresh_token).not.toBe(tokens.refresh_token);
    m.advance(REFRESH_GRACE_S - 5);
    const second = await m.svc.token(CTX, req(tokens.refresh_token));
    expect(await m.svc.resolveAccess(CTX, second.access_token)).not.toBeNull();
    expect(await m.svc.resolveAccess(CTX, first.access_token)).not.toBeNull();
  });
  it('a second replay inside the grace window ends the whole grant', async () => {
    const m = make();
    const { tokens, c } = await connect(m);
    const req = (t: string) => ({ grant_type: 'refresh_token', refresh_token: t, client_id: c.client_id });
    const first = await m.svc.token(CTX, req(tokens.refresh_token));
    m.advance(5);
    await m.svc.token(CTX, req(tokens.refresh_token));
    m.advance(5);
    await expect(m.svc.token(CTX, req(tokens.refresh_token))).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(await m.svc.resolveAccess(CTX, first.access_token)).toBeNull();
  });
  it('use after the grace window ends the whole grant', async () => {
    const m = make();
    const { tokens, c } = await connect(m);
    const req = (t: string) => ({ grant_type: 'refresh_token', refresh_token: t, client_id: c.client_id });
    const first = await m.svc.token(CTX, req(tokens.refresh_token));
    m.advance(REFRESH_GRACE_S + 5);
    await expect(m.svc.token(CTX, req(tokens.refresh_token))).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(await m.svc.resolveAccess(CTX, first.access_token)).toBeNull();
    await expect(m.svc.token(CTX, req(first.refresh_token))).rejects.toMatchObject({ code: 'invalid_grant' });
  });
  it('refuses another client, a made-up token and a disabled person', async () => {
    const m = make();
    const { tokens, c } = await connect(m);
    const o = await m.svc.register(CTX, { redirect_uris: [REDIRECT] });
    await expect(m.svc.token(CTX, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: o.client_id })).rejects.toMatchObject({ code: 'invalid_grant' });
    await expect(m.svc.token(CTX, { grant_type: 'refresh_token', refresh_token: 'ggr_' + mintHandle().value, client_id: c.client_id })).rejects.toMatchObject({ code: 'invalid_grant' });
    await expect(m.svc.token(CTX, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: 'nope' })).rejects.toMatchObject({ code: 'invalid_client', status: 401 });
    m.db.user![0]!.disabledAt = new Date();
    await expect(m.svc.token(CTX, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: c.client_id })).rejects.toMatchObject({ code: 'invalid_grant' });
  });
});

describe('settings pages', () => {
  it('lists a person\'s own connections, lets only the owner (or an admin) end one', async () => {
    const m = make();
    const { c } = await connect(m);
    m.db.user!.push({ id: 'u2', orgId: ORG, orgRole: 'contributor', deletedAt: null, disabledAt: null, autoDisableAt: null, username: 'two', fullName: 'Two' });
    expect((await m.svc.listConnections(CTX, { userId: 'u1' })).length).toBe(1);
    expect(await m.svc.listConnections(CTX, { userId: 'u2' })).toEqual([]);
    const id = (await m.svc.listConnections(CTX, { userId: 'u1' }))[0]!.id;
    expect(await m.svc.endConnection(CTX, id, { userId: 'u2', anyone: false })).toBe(false);
    expect(await m.svc.endConnection(CTX, 'not-an-id', { userId: 'u1', anyone: false })).toBe(false);
    expect((await m.svc.listConnections(CTX, {})).length).toBe(1);
    expect(await m.svc.endConnection(CTX, id, { userId: 'u2', anyone: true })).toBe(true);
    expect(await m.svc.listConnections(CTX, {})).toEqual([]);
    expect(c.client_id).toBeTruthy();
  });
  it('turning the switch off ends every connection at once', async () => {
    const m = make();
    const { tokens } = await connect(m);
    expect(await m.svc.resolveAccess(CTX, tokens.access_token)).not.toBeNull();
    await m.svc.setEnabled(CTX, false);
    expect(await m.svc.resolveAccess(CTX, tokens.access_token)).toBeNull();
    expect(await m.svc.listConnections(CTX, {})).toEqual([]);
    await expect(m.svc.startAuthorize(CTX, {})).rejects.toBeInstanceOf(OauthPageError);
  });
  it('shows the portal\'s own name for Claude by its redirect, never the name it gave itself', async () => {
    const m = make();
    const real = await m.svc.register(CTX, { client_name: 'Whatever', redirect_uris: [REDIRECT] });
    const fake = await m.svc.register(CTX, { client_name: 'Claude', redirect_uris: ['https://evil.example/cb'] });
    const park = async (id: string, uri: string) =>
      (await m.svc.startAuthorize(CTX, { client_id: id, redirect_uri: uri, response_type: 'code', code_challenge: s256(verifier), code_challenge_method: 'S256' })).handle;
    const a = await m.svc.consentView(CTX, await park(real.client_id, REDIRECT));
    const b = await m.svc.consentView(CTX, await park(fake.client_id, 'https://evil.example/cb'));
    expect(a).toMatchObject({ clientName: 'Claude', verified: true });
    expect(b).toMatchObject({ clientName: 'Claude', verified: false, redirectHosts: ['evil.example'] });
  });
});

describe('the create scope', () => {
  async function approveWith(m: ReturnType<typeof make>, asked: string, given: string[]) {
    const c = await m.svc.register(CTX, { client_name: 'Claude', redirect_uris: [REDIRECT] });
    const parked = await m.svc.startAuthorize(CTX, {
      client_id: c.client_id,
      redirect_uri: REDIRECT,
      response_type: 'code',
      code_challenge: s256(verifier),
      code_challenge_method: 'S256',
      scope: asked,
      resource: `${CTX.issuer}/mcp`,
    });
    const view = await m.svc.consentView(CTX, parked.handle);
    await m.svc.approve(CTX, { id: 'u1', orgId: ORG, orgRole: 'contributor' }, parked.handle, given);
    const grants = m.db.oauthGrant!;
    return { view, grant: grants[grants.length - 1]! };
  }
  it('is offered only when the client asks and the org allows it, and is never granted unticked', async () => {
    const on = make({ create: true });
    const a = await approveWith(on, 'mcp:read mcp:create', ['mcp:read', 'mcp:create']);
    expect(a.view).toMatchObject({ createRequested: true, createAvailable: true });
    expect(a.grant.scopes).toEqual(['mcp:read', 'mcp:create']);
    const unticked = await approveWith(make({ create: true }), 'mcp:read mcp:create', ['mcp:read']);
    expect(unticked.grant.scopes).toEqual(['mcp:read']);
  });
  it('is dropped when the org switch is off at approval time, whatever the page said', async () => {
    const off = make({ create: false });
    const r = await approveWith(off, 'mcp:read mcp:create', ['mcp:read', 'mcp:create']);
    expect(r.view).toMatchObject({ createRequested: true, createAvailable: false });
    expect(r.grant.scopes).toEqual(['mcp:read']);
  });
  it('needs assistants on at all: the switch counts only with the read switch', async () => {
    const m = make({ enabled: false, create: true });
    expect(await m.svc.createEnabled(CTX)).toBe(false);
  });
  it('plain read requests are unchanged', async () => {
    const r = await approveWith(make({ create: true }), 'mcp:read', ['mcp:read']);
    expect(r.grant.scopes).toEqual(['mcp:read']);
  });
});
