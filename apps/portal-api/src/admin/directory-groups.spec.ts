// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  cleanQuery,
  decodeCursor,
  DirectoryGroupsService,
  encodeCursor,
  firstPageUrl,
  isGroupsPageUrl,
  parseGroups,
  tokenFailure,
  type GraphDeps,
} from './directory-groups.js';

type GetAnswer = { status: number; json: unknown };
const TENANT = '11111111-2222-3333-4444-555555555555';
const provider = {
  clientId: 'app-id',
  tokenUrl: `https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`,
};

function build(opts: { secret?: string | null; graph?: Partial<GraphDeps>; tokenUrl?: string } = {}) {
  const keycloak = { getOidcProvider: jest.fn(async () => ({ ...provider, tokenUrl: opts.tokenUrl ?? provider.tokenUrl })) };
  const check = { readClientSecret: jest.fn(async () => (opts.secret === undefined ? 'the-secret' : opts.secret)) };
  const svc = new DirectoryGroupsService(keycloak as never, check as never);
  const graph: GraphDeps = {
    token: jest.fn(async () => ({ accessToken: 'tok', ttlMs: 60_000 })),
    get: jest.fn(async () => ({ status: 200, json: { value: [{ id: 'g1', displayName: 'Beta' }, { id: 'g2', displayName: 'Alpha' }] } })),
    ...opts.graph,
  };
  svc.graph = graph;
  return { svc, graph };
}

describe('directory group helpers', () => {
  it('cleans a search phrase', () => {
    expect(cleanQuery('  gis "team"\n')).toBe('gis team');
    expect(cleanQuery(5)).toBe('');
    expect(cleanQuery('x'.repeat(200))).toHaveLength(60);
  });
  it('builds the first page for security groups, with a search only when asked', () => {
    const plain = new URL(firstPageUrl(''));
    expect(plain.searchParams.get('$search')).toBeNull();
    expect(plain.searchParams.get('$filter')).toBe('securityEnabled eq true');
    expect(plain.searchParams.get('$select')).toBe('id,displayName');
    expect(new URL(firstPageUrl('gis')).searchParams.get('$search')).toBe('"displayName:gis"');
  });
  it('only follows paging addresses on the Graph groups list', () => {
    const ok = 'https://graph.microsoft.com/v1.0/groups?$skiptoken=abc';
    expect(isGroupsPageUrl(ok)).toBe(true);
    for (const bad of [
      'http://graph.microsoft.com/v1.0/groups',
      'https://evil.example/v1.0/groups',
      'https://graph.microsoft.com.evil.example/v1.0/groups',
      'https://graph.microsoft.com/v1.0/users',
      'https://u:p@graph.microsoft.com/v1.0/groups',
      'not a url',
    ]) {
      expect(isGroupsPageUrl(bad)).toBe(false);
    }
    expect(decodeCursor(encodeCursor(ok))).toBe(ok);
    expect(decodeCursor(encodeCursor('https://evil.example/v1.0/groups'))).toBeNull();
    expect(decodeCursor('')).toBeNull();
    expect(decodeCursor(7)).toBeNull();
  });
  it('keeps only an id and a name, sorted, and ignores a foreign next link', () => {
    const r = parseGroups({
      value: [{ id: 'b', displayName: 'Zed', mail: 'x@y' }, { id: 'a', displayName: ' Alpha ' }, { id: 'c' }, { displayName: 'no id' }, 7],
      '@odata.nextLink': 'https://evil.example/v1.0/groups?x=1',
    });
    expect(r.groups).toEqual([{ id: 'a', name: 'Alpha' }, { id: 'c', name: 'c' }, { id: 'b', name: 'Zed' }]);
    expect(r.nextLink).toBeNull();
    expect(parseGroups(null).groups).toEqual([]);
  });
  it('reads token failures', () => {
    expect(tokenFailure(401, 'AADSTS7000215: Invalid client secret')).toBe('secret_rejected');
    expect(tokenFailure(400, '{"error":"invalid_client"}')).toBe('secret_rejected');
    expect(tokenFailure(503, 'down')).toBe('unavailable');
  });
});

describe('DirectoryGroupsService', () => {
  it('lists groups and never returns the secret or the token', async () => {
    const { svc, graph } = build();
    const r = await svc.list('o1', 'microsoft', {});
    expect(r).toMatchObject({ ok: true, groups: [{ id: 'g2', name: 'Alpha' }, { id: 'g1', name: 'Beta' }], next: null });
    expect(JSON.stringify(r)).not.toContain('the-secret');
    expect(JSON.stringify(r)).not.toContain('tok');
    expect(graph.token).toHaveBeenCalledWith(provider.tokenUrl, 'app-id', 'the-secret');
  });
  it('reuses the token for the next request', async () => {
    const { svc, graph } = build();
    await svc.list('o1', 'microsoft', {});
    await svc.list('o1', 'microsoft', { q: 'a' });
    expect(graph.token).toHaveBeenCalledTimes(1);
  });
  it('does not reuse a token after the secret or the tenant changes', async () => {
    const keycloak = { getOidcProvider: jest.fn(async () => provider) };
    let secret = 'one';
    const check = { readClientSecret: jest.fn(async () => secret) };
    const svc = new DirectoryGroupsService(keycloak as never, check as never);
    const token = jest.fn(async () => ({ accessToken: 'tok', ttlMs: 60_000 }));
    svc.graph = { token, get: jest.fn(async () => ({ status: 200, json: { value: [] } })) };
    await svc.list('o1', 'a', {});
    await svc.list('o1', 'a', {});
    expect(token).toHaveBeenCalledTimes(1);
    secret = 'two';
    await svc.list('o1', 'a', {});
    expect(token).toHaveBeenCalledTimes(2);
    keycloak.getOidcProvider.mockResolvedValue({ ...provider, tokenUrl: provider.tokenUrl.replace(TENANT, 'aaaaaaaa-2222-3333-4444-555555555555') });
    await svc.list('o1', 'a', {});
    expect(token).toHaveBeenCalledTimes(3);
  });
  it('asks for a new token once when Graph says the token is stale', async () => {
    const get = jest
      .fn<Promise<GetAnswer>, [string, string]>()
      .mockResolvedValueOnce({ status: 401, json: null })
      .mockResolvedValueOnce({ status: 200, json: { value: [] } });
    const { svc, graph } = build({ graph: { get } });
    expect(await svc.list('o1', 'microsoft', {})).toMatchObject({ ok: true });
    expect(graph.token).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledTimes(2);
  });
  it('drops the cached token when Microsoft says no permission, so a new grant is seen at once', async () => {
    const get = jest
      .fn<Promise<GetAnswer>, [string, string]>()
      .mockResolvedValueOnce({ status: 403, json: null })
      .mockResolvedValueOnce({ status: 200, json: { value: [] } });
    const { svc, graph } = build({ graph: { get } });
    expect(await svc.list('o1', 'microsoft', {})).toMatchObject({ ok: false, reason: 'no_permission' });
    expect(await svc.list('o1', 'microsoft', {})).toMatchObject({ ok: true });
    expect(graph.token).toHaveBeenCalledTimes(2);
  });
  it('gives a plain reason instead of a list', async () => {
    expect(await build({ secret: null }).svc.list('o1', 'a', {})).toMatchObject({ ok: false, reason: 'no_secret' });
    expect(await build({ tokenUrl: 'https://example.org/token' }).svc.list('o1', 'a', {})).toMatchObject({ ok: false, reason: 'not_microsoft' });
    expect(
      await build({ tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token' }).svc.list('o1', 'a', {}),
    ).toMatchObject({ ok: false, reason: 'not_microsoft' });
    const rejected = build({ graph: { token: jest.fn(async () => Promise.reject('secret_rejected')) } });
    expect(await rejected.svc.list('o1', 'a', {})).toMatchObject({ ok: false, reason: 'secret_rejected' });
    const denied = build({ graph: { get: jest.fn(async () => ({ status: 403, json: null })) } });
    expect(await denied.svc.list('o1', 'a', {})).toMatchObject({ ok: false, reason: 'no_permission', permission: 'Group.ReadBasic.All' });
    const down = build({ graph: { get: jest.fn(async () => ({ status: 500, json: null })) } });
    expect(await down.svc.list('o1', 'a', {})).toMatchObject({ ok: false, reason: 'unavailable' });
  });
  it('refuses a paging cursor that is not a Graph groups address', async () => {
    const { svc, graph } = build();
    const r = await svc.list('o1', 'microsoft', { cursor: encodeCursor('https://evil.example/v1.0/groups') });
    expect(r).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(graph.get).not.toHaveBeenCalled();
  });
  it('follows a good cursor and hands back the next one', async () => {
    const next = 'https://graph.microsoft.com/v1.0/groups?$skiptoken=zzz';
    const get = jest.fn<Promise<GetAnswer>, [string, string]>(async () => ({ status: 200, json: { value: [{ id: 'g3', displayName: 'C' }], '@odata.nextLink': next } }));
    const { svc } = build({ graph: { get } });
    const r = await svc.list('o1', 'microsoft', { cursor: encodeCursor('https://graph.microsoft.com/v1.0/groups?$skiptoken=abc') });
    expect(r).toMatchObject({ ok: true, next: encodeCursor(next) });
    expect(get.mock.calls[0]![0]).toContain('skiptoken=abc');
  });

  it('looks up names for mapped IDs, skips what Microsoft does not know, and ignores a non-ID', async () => {
    const A = 'aaaaaaaa-1111-2222-3333-444444444444';
    const B = 'bbbbbbbb-1111-2222-3333-444444444444';
    const get = jest.fn<Promise<GetAnswer>, [string, string]>(async (url) =>
      url.includes(A) ? { status: 200, json: { id: A, displayName: ' Team A ' } } : { status: 404, json: null },
    );
    const { svc } = build({ graph: { get } });
    const r = await svc.names('o1', 'microsoft', [A, B, 'not-an-id', A.toUpperCase()]);
    expect(r).toEqual({ ok: true, names: { [A]: 'Team A' } });
    expect(get).toHaveBeenCalledTimes(2);
  });
  it('says why names cannot be looked up', async () => {
    expect(await build({ secret: null }).svc.names('o1', 'a', ['aaaaaaaa-1111-2222-3333-444444444444'])).toEqual({ ok: false, reason: 'no_secret' });
    const denied = build({ graph: { get: jest.fn(async () => ({ status: 403, json: null })) } });
    expect(await denied.svc.names('o1', 'a', ['aaaaaaaa-1111-2222-3333-444444444444'])).toEqual({ ok: false, reason: 'no_permission' });
  });
  it('asks for the names together and stops waiting after its time budget', async () => {
    jest.useFakeTimers();
    try {
      const A = 'aaaaaaaa-1111-2222-3333-444444444444';
      const B = 'bbbbbbbb-1111-2222-3333-444444444444';
      const get = jest.fn<Promise<GetAnswer>, [string, string]>((url) =>
        url.includes(A) ? new Promise<GetAnswer>(() => undefined) : Promise.resolve({ status: 200, json: { displayName: 'Team B' } }),
      );
      const { svc } = build({ graph: { get } });
      const pending = svc.names('o1', 'microsoft', [A, B]);
      await jest.advanceTimersByTimeAsync(10_001);
      expect(await pending).toEqual({ ok: true, names: { [B]: 'Team B' } });
      expect(get).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
