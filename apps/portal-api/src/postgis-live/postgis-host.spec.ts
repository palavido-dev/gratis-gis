// SPDX-License-Identifier: AGPL-3.0-or-later
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';

import { BadRequestException } from '@nestjs/common';

import {
  assertNotPortalDatabase,
  assertPostgisHost,
  assertPostgisHostOnSave,
  currentHostDenials,
  createStackResolver,
  guardedPostgisLookup,
  normalizePostgisHost,
  postgisGuardedStream,
  postgisHostBlockReason,
  resolveStackName,
  setStackAddressesForTests,
} from './postgis-host.js';

// Nothing here reaches real DNS: the stack's addresses are fixed.
beforeAll(() => setStackAddressesForTests(async () => new Set<string>()));
afterAll(() => setStackAddressesForTests(null));

describe('postgisHostBlockReason', () => {
  it('allows a LAN address and a normal hostname', () => {
    expect(postgisHostBlockReason('192.168.1.20')).toBeNull();
    expect(postgisHostBlockReason('db.example.org')).toBeNull();
    expect(postgisHostBlockReason('100.64.1.2')).toBeNull();
    expect(postgisHostBlockReason('gisdb')).toBeNull();
  });

  it('refuses loopback, link-local, metadata, and stack service names', () => {
    expect(postgisHostBlockReason('127.0.0.1')).toBe('blocked-address');
    expect(postgisHostBlockReason('0.0.0.0')).toBe('blocked-address');
    expect(postgisHostBlockReason('169.254.169.254')).toBe('blocked-address');
    expect(postgisHostBlockReason('[::1]')).toBe('blocked-address');
    expect(postgisHostBlockReason('fe80::1')).toBe('blocked-address');
    expect(postgisHostBlockReason('localhost')).toBe('loopback');
    expect(postgisHostBlockReason('postgres')).toBe('stack-service');
    expect(postgisHostBlockReason('Keycloak')).toBe('stack-service');
  });
});

describe('postgisHostBlockReason with other IPv6 spellings', () => {
  it.each([
    '0:0:0:0:0:0:0:1',
    '[0:0:0:0:0:0:0:1]',
    '::ffff:7f00:1',
    '[::ffff:a9fe:a9fe]',
    '::ffff:127.0.0.1',
  ])('refuses %s', (host) => {
    expect(postgisHostBlockReason(host)).toBe('blocked-address');
  });

  it('still allows a LAN address written as v4-mapped hex', () => {
    expect(postgisHostBlockReason('::ffff:c0a8:0105')).toBeNull();
  });
});

describe('assertPostgisHost', () => {
  it('refuses a name when any DNS answer is link-local', async () => {
    await expect(
      assertPostgisHost('rebind.example', async () => [
        { address: '1.2.3.4' },
        { address: '169.254.169.254' },
      ]),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('allows a name that resolves to a LAN address', async () => {
    await expect(
      assertPostgisHost('db.lan', async () => [{ address: '10.1.2.3' }]),
    ).resolves.toBeUndefined();
  });
});

describe('assertPostgisHostOnSave', () => {
  it('leaves an unchanged host alone, even a stack service name', async () => {
    const data = { protocol: 'postgis_live', host: 'postgres' };
    await expect(
      assertPostgisHostOnSave(data, data, async () => {
        throw new Error('lookup should not run');
      }),
    ).resolves.toBeUndefined();
  });

  it('refuses changing the host onto a stack service', async () => {
    await expect(
      assertPostgisHostOnSave(
        { protocol: 'postgis_live', host: '192.168.1.20' },
        { protocol: 'postgis_live', host: 'minio' },
        async () => [{ address: '1.2.3.4' }],
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('own interface addresses and the operator deny list (17-9)', () => {
  const interfaces = {
    lo: [{ address: '127.0.0.1' }],
    eth0: [{ address: '172.18.0.5' }, { address: 'fd00::5' }],
  } as never;

  it('refuses the API container own addresses but not the rest of its range', () => {
    const denials = currentHostDenials({}, interfaces);
    expect(postgisHostBlockReason('172.18.0.5', denials)).toBe('denied');
    expect(postgisHostBlockReason('[fd00::5]', denials)).toBe('denied');
    expect(postgisHostBlockReason('172.18.0.6', denials)).toBeNull();
    expect(postgisHostBlockReason('192.168.1.20', denials)).toBeNull();
  });

  it('refuses names, addresses and IPv4 ranges from POSTGIS_LIVE_DENY_HOSTS', () => {
    const denials = currentHostDenials(
      { POSTGIS_LIVE_DENY_HOSTS: ' gg_default , 10.9.9.9, 172.20.0.0/16 ,bad/99' },
      {} as never,
    );
    expect(postgisHostBlockReason('GG_default', denials)).toBe('denied');
    expect(postgisHostBlockReason('10.9.9.9', denials)).toBe('denied');
    expect(postgisHostBlockReason('172.20.4.1', denials)).toBe('denied');
    expect(postgisHostBlockReason('172.21.0.1', denials)).toBeNull();
  });

  it('refuses only the portal database on the portal database server', async () => {
    const env = {
      DATABASE_URL: 'postgresql://app:pw@Gisdb.example.net:5432/portal?sslmode=require',
      SYSTEM_DATABASE_URL: 'postgresql://sys:pw@10.7.7.7/portal_system',
      OWNER_DATABASE_URL: 'not a url',
    };
    const addresses: Record<string, string> = { 'gisdb.example.net': '10.7.7.1', 'alias.example.net': '10.7.7.7', 'other.example.net': '203.0.113.9' };
    const lookup = async (h: string) => [{ address: addresses[h] ?? '203.0.113.50' }];
    // The portal's own server answers at 10.7.7.1 and the system login names 10.7.7.7.
    // The same server by name, by address or by another name, the same port and database.
    await expect(assertNotPortalDatabase({ host: 'gisdb.example.net', database: 'portal' }, lookup, env)).rejects.toThrow(/portal's own database/);
    await expect(assertNotPortalDatabase({ host: '10.7.7.7', port: 5432, database: 'portal_system' }, lookup, env)).rejects.toBeInstanceOf(BadRequestException);
    await expect(assertNotPortalDatabase({ host: 'alias.example.net', database: 'portal_system' }, lookup, env)).rejects.toBeInstanceOf(BadRequestException);
    // Another database on that server, another port, or another server stay allowed.
    await expect(assertNotPortalDatabase({ host: 'gisdb.example.net', database: 'gis_data' }, lookup, env)).resolves.toBeUndefined();
    await expect(assertNotPortalDatabase({ host: 'gisdb.example.net', port: 6432, database: 'portal' }, lookup, env)).resolves.toBeUndefined();
    await expect(assertNotPortalDatabase({ host: 'other.example.net', database: 'portal' }, lookup, env)).resolves.toBeUndefined();
  });

  it('asks to try again when a name cannot be looked up, and leaves saved connections alone', async () => {
    const env = { DATABASE_URL: 'postgresql://portal@db.internal:5432/portal' };
    const failing = async () => {
      throw new Error('ESERVFAIL');
    };
    await expect(assertNotPortalDatabase({ host: 'gisdb.example.net', database: 'portal' }, failing, env)).rejects.toThrow(/Try again/);
    await expect(assertNotPortalDatabase({ host: 'gisdb.example.net', database: 'gis_data' }, failing, env)).resolves.toBeUndefined();
    await expect(assertNotPortalDatabase({ host: 'gisdb.example.net', database: 'portal' }, failing, env, 'allow')).resolves.toBeUndefined();
    await expect(assertNotPortalDatabase({ host: 'db.internal', database: 'portal' }, failing, env, 'allow')).rejects.toThrow(/own database/);
  });

  it('refuses a name that resolves to an own address', async () => {
    const denials = currentHostDenials({}, interfaces);
    await expect(
      assertPostgisHost('postgres.gg_default', async () => [{ address: '172.18.0.5' }], denials),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      assertPostgisHost('gisdb.lan', async () => [{ address: '192.168.1.20' }], denials),
    ).resolves.toBeUndefined();
  });
});

describe('POSTGIS_LIVE_ALLOW_HOSTS (host-network installs)', () => {
  const interfaces = {
    lo: [{ address: '127.0.0.1' }],
    eth0: [{ address: '192.168.1.10' }],
  } as never;

  it('exempts a listed address or name from the own-address rule', async () => {
    const denials = currentHostDenials(
      { POSTGIS_LIVE_ALLOW_HOSTS: '192.168.1.10, gisbox.lan' },
      interfaces,
    );
    expect(postgisHostBlockReason('192.168.1.10', denials)).toBeNull();
    await expect(
      assertPostgisHost('gisbox.lan', async () => [{ address: '192.168.1.10' }], {
        ...currentHostDenials({ POSTGIS_LIVE_ALLOW_HOSTS: 'gisbox.lan' }, interfaces),
      }),
    ).resolves.toBeUndefined();
  });

  it('still refuses the own address when it is not listed', () => {
    const denials = currentHostDenials({}, interfaces);
    expect(postgisHostBlockReason('192.168.1.10', denials)).toBe('denied');
  });

  it('never exempts loopback or a deny-list entry', () => {
    const denials = currentHostDenials(
      {
        POSTGIS_LIVE_ALLOW_HOSTS: '127.0.0.1,10.0.0.5',
        POSTGIS_LIVE_DENY_HOSTS: '10.0.0.5',
      },
      interfaces,
    );
    expect(postgisHostBlockReason('127.0.0.1', denials)).toBe('blocked-address');
    expect(postgisHostBlockReason('10.0.0.5', denials)).toBe('denied');
  });
});

describe('guardedPostgisLookup', () => {
  const ask = (
    guard: ReturnType<typeof guardedPostgisLookup>,
    host: string,
    options: unknown = {},
  ) =>
    new Promise<{ err: NodeJS.ErrnoException | null; address: unknown; family: number | undefined }>(
      (resolve) => guard(host, options, (err, address, family) => resolve({ err, address, family })),
    );
  const denials = currentHostDenials({}, {});

  it('hands the socket the address it checked', async () => {
    const guard = guardedPostgisLookup('new', async () => [{ address: '10.1.2.3' }], () => denials);
    const out = await ask(guard, 'db.lan');
    expect(out.err).toBeNull();
    expect(out.address).toBe('10.1.2.3');
    expect(out.family).toBe(4);
  });

  it('answers with every address when asked for all of them', async () => {
    const guard = guardedPostgisLookup(
      'new',
      async () => [{ address: '10.1.2.3' }, { address: 'fd00::5' }],
      () => denials,
    );
    const out = await ask(guard, 'db.lan', { all: true });
    expect(out.address).toEqual([
      { address: '10.1.2.3', family: 4 },
      { address: 'fd00::5', family: 6 },
    ]);
  });

  it('checks again on every connection, so a changed answer is refused', async () => {
    const answers = [[{ address: '10.1.2.3' }], [{ address: '169.254.169.254' }]];
    let calls = 0;
    const guard = guardedPostgisLookup('new', async () => answers[calls++]!, () => denials);
    expect((await ask(guard, 'rebind.example')).err).toBeNull();
    const second = await ask(guard, 'rebind.example');
    expect(second.err?.code).toBe('EHOSTREFUSED');
  });

  it('refuses a name when any one answer is blocked', async () => {
    const guard = guardedPostgisLookup(
      'new',
      async () => [{ address: '10.1.2.3' }, { address: '127.0.0.1' }],
      () => denials,
    );
    expect((await ask(guard, 'mixed.example', { all: true })).err?.code).toBe('EHOSTREFUSED');
  });

  it.each(['::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', 'ff02::1'])(
    'refuses an IPv6 answer of %s',
    async (address) => {
      const guard = guardedPostgisLookup('new', async () => [{ address }], () => denials);
      expect((await ask(guard, 'v6.example')).err?.code).toBe('EHOSTREFUSED');
    },
  );

  it('refuses an address on the operator deny list', async () => {
    const deny = currentHostDenials({ POSTGIS_LIVE_DENY_HOSTS: '10.9.0.0/16' }, {});
    const guard = guardedPostgisLookup('saved', async () => [{ address: '10.9.1.1' }], () => deny);
    expect((await ask(guard, 'db.lan')).err?.code).toBe('EHOSTREFUSED');
  });

  it('applies the own-address rule to a new connection only', async () => {
    const own = currentHostDenials(
      {},
      { eth0: [{ address: '10.0.0.5', family: 'IPv4' } as never] },
    );
    const lookup = async () => [{ address: '10.0.0.5' }];
    const fresh = guardedPostgisLookup('new', lookup, () => own);
    expect((await ask(fresh, 'db.lan')).err?.code).toBe('EHOSTREFUSED');
    const saved = guardedPostgisLookup('saved', lookup, () => own);
    expect((await ask(saved, 'db.lan')).err).toBeNull();
  });

  it('reports a failed lookup as not found', async () => {
    const guard = guardedPostgisLookup(
      'new',
      async () => {
        throw new Error('boom');
      },
      () => denials,
    );
    expect((await ask(guard, 'gone.example')).err?.code).toBe('ENOTFOUND');
  });
});

describe('postgisGuardedStream', () => {
  const denials = currentHostDenials({}, {});

  async function dial(
    mode: 'new' | 'saved',
    host: string,
    address: string,
    port: number,
  ): Promise<{ lookedUp: string[]; code: string | undefined }> {
    const lookedUp: string[] = [];
    const socket = postgisGuardedStream(
      mode,
      host,
      async (name) => {
        lookedUp.push(name);
        return [{ address }];
      },
      () => denials,
    )();
    const code = await new Promise<string | undefined>((resolve) => {
      socket.once('error', (err: NodeJS.ErrnoException) => resolve(err.code));
      socket.once('connect', () => {
        socket.destroy();
        resolve(undefined);
      });
      // An address nothing answers on can hang; the lookups are what is checked.
      setTimeout(() => resolve(undefined), 500).unref();
      socket.connect(port, host);
    });
    socket.destroy();
    return { lookedUp, code };
  }

  it('looks the name up itself and refuses a blocked answer', async () => {
    const server = createServer((s) => s.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    let connections = 0;
    server.on('connection', () => (connections += 1));
    try {
      const out = await dial('new', 'rebind.example', '127.0.0.1', port);
      expect(out.lookedUp).toEqual(['rebind.example']);
      expect(out.code).toBe('EHOSTREFUSED');
      expect(connections).toBe(0);
    } finally {
      server.close();
    }
  });

  it('refuses a saved name that now answers with a loopback address', async () => {
    const out = await dial('saved', 'was-fine.example', '127.0.0.1', 5432);
    expect(out.code).toBe('EHOSTREFUSED');
  });

  it('leaves a saved host that is blocked as written alone', async () => {
    const out = await dial('saved', 'localhost', '10.0.0.1', 1);
    // Not resolved by the guard: Node's own lookup of localhost is used.
    expect(out.lookedUp).toEqual([]);
  });

  it('does not look up a literal address', async () => {
    // A saved loopback literal dials this machine only, and nothing is looked up.
    const out = await dial('saved', '127.0.0.1', '10.0.0.1', 1);
    expect(out.lookedUp).toEqual([]);
  });
});

describe('trailing dots', () => {
  it('reads postgres. as the stack service postgres', () => {
    expect(normalizePostgisHost(' Postgres. ')).toBe('Postgres');
    expect(postgisHostBlockReason('postgres.')).toBe('stack-service');
    expect(postgisHostBlockReason('minio..')).toBe('stack-service');
    expect(postgisHostBlockReason('localhost.')).toBe('loopback');
    expect(postgisHostBlockReason('x.localhost.')).toBe('loopback');
    expect(postgisHostBlockReason('db.example.org.')).toBeNull();
  });

  it('refuses a new connection to postgres.', async () => {
    await expect(
      assertPostgisHost('postgres.', async () => [{ address: '10.1.2.3' }]),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('addresses of the stack services', () => {
  const none = currentHostDenials({}, {});
  const stack = async () => new Set(['172.18.0.3']);

  it('refuses a name that answers with a stack service address', async () => {
    await expect(
      assertPostgisHost('mine.example', async () => [{ address: '172.18.0.3' }], none, stack),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses the address typed as a literal', async () => {
    await expect(assertPostgisHost('172.18.0.3', undefined, none, stack)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });

  it('allows a neighbouring address and an external database server', async () => {
    await expect(
      assertPostgisHost('172.18.0.9', undefined, none, stack),
    ).resolves.toBeUndefined();
    await expect(
      assertPostgisHost('db.example.org', async () => [{ address: '203.0.113.7' }], none, stack),
    ).resolves.toBeUndefined();
  });

  it('lets the allow list exempt a new connection', async () => {
    const allowed = currentHostDenials({ POSTGIS_LIVE_ALLOW_HOSTS: '172.18.0.3' }, {});
    await expect(assertPostgisHost('172.18.0.3', undefined, allowed, stack)).resolves.toBeUndefined();
  });

  it('refuses a saved name that answers with one too', async () => {
    const guard = guardedPostgisLookup('saved', async () => [{ address: '172.18.0.3' }], () => none, stack);
    const err = await new Promise<NodeJS.ErrnoException | null>((r) =>
      guard('old.example', {}, (e) => r(e)),
    );
    expect(err?.code).toBe('EHOSTREFUSED');
  });

  it('skips names that do not resolve (no stack)', async () => {
    await expect(
      assertPostgisHost('db.example.org', async () => [{ address: '10.1.2.3' }], none, async () => new Set()),
    ).resolves.toBeUndefined();
  });
});

describe('operator denials on saved connections', () => {
  const deny = currentHostDenials({ POSTGIS_LIVE_DENY_HOSTS: 'old-db.example,10.7.7.7' }, {});
  const empty = async () => new Set<string>();

  async function savedDial(host: string) {
    const socket = postgisGuardedStream('saved', host, async () => [{ address: '10.1.2.3' }], () => deny, empty)();
    return new Promise<string | undefined>((resolve) => {
      socket.once('error', (e: NodeJS.ErrnoException) => resolve(e.code));
      socket.connect(5432, host);
    }).finally(() => socket.destroy());
  }

  it('stops a saved name the operator now denies', async () => {
    expect(await savedDial('old-db.example')).toBe('EHOSTREFUSED');
  });

  it('stops a saved address the operator now denies', async () => {
    expect(await savedDial('10.7.7.7')).toBe('EHOSTREFUSED');
  });
});

const flush = () => new Promise((r) => setTimeout(r, 30));

describe('createStackResolver', () => {
  const dns = (table: Record<string, string[] | string>) => async (name: string) => {
    const hit = table[name];
    if (hit === undefined) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
    if (typeof hit === 'string') throw Object.assign(new Error(hit), { code: hit });
    return hit.map((address) => ({ address }));
  };
  const own = () => new Set(['172.18.0.5']);
  let clock = 0;
  const now = () => clock;
  beforeEach(() => {
    clock = 1_000;
  });

  it('collects the service addresses on the Compose network', async () => {
    const get = createStackResolver({
      resolve: dns({ 'portal-api': ['172.18.0.5'], postgres: ['172.18.0.3'], minio: ['172.18.0.4'] }),
      own,
      now,
    });
    expect([...(await get())!].sort()).toEqual(['172.18.0.3', '172.18.0.4', '172.18.0.5']);
  });

  it('is empty on a host-network or NAS install where a LAN server is called postgres', async () => {
    const get = createStackResolver({
      resolve: dns({ postgres: ['192.168.1.50'] }),
      own,
      now,
    });
    expect((await get())!.size).toBe(0);
    const lanDb = createStackResolver({
      resolve: dns({ 'portal-api': ['192.168.1.9'], postgres: ['192.168.1.50'] }),
      own,
      now,
    });
    expect((await lanDb())!.size).toBe(0);
  });

  it('is empty outside Docker where no stack name exists', async () => {
    const get = createStackResolver({ resolve: dns({}), own, now });
    expect((await get())!.size).toBe(0);
  });

  it('keeps the last good set when a refresh times out, and refreshes in the background', async () => {
    let table: Record<string, string[] | string> = {
      'portal-api': ['172.18.0.5'],
      postgres: ['172.18.0.3'],
    };
    const get = createStackResolver({ resolve: (n) => dns(table)(n), own, now });
    expect((await get())!.has('172.18.0.3')).toBe(true);
    clock += 31_000;
    table = { 'portal-api': ['172.18.0.5'], postgres: 'ETIMEOUT' };
    // Stale: served at once, refresh runs behind it.
    expect((await get())!.has('172.18.0.3')).toBe(true);
    await flush();
    expect((await get())!.has('172.18.0.3')).toBe(true);
    // Later, with the network answering again, the set follows it.
    clock += 31_000;
    table = { 'portal-api': ['172.18.0.5'], postgres: ['172.18.0.8'] };
    await get();
    await flush();
    expect([...(await get())!]).toContain('172.18.0.8');
  });

  it('settles as empty when portal-api cannot be looked up, after a bounded number of tries', async () => {
    for (const code of ['ESERVFAIL', 'EREFUSED', 'ECONNREFUSED', 'ETIMEOUT']) {
      clock = 1_000;
      const warn = jest.fn();
      const get = createStackResolver({
        resolve: (n) => dns({ 'portal-api': code, postgres: ['192.168.1.50'] })(n),
        own,
        now,
        warn,
      });
      expect(await get()).toBeNull();
      clock += 5_000;
      expect(await get()).toBeNull();
      clock += 5_000;
      const third = await get();
      expect(third).not.toBeNull();
      expect(third!.size).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
    }
  });

  it('lets a list that finishes later replace the settled one', async () => {
    let table: Record<string, string[] | string> = { 'portal-api': 'ESERVFAIL' };
    const get = createStackResolver({ resolve: (n) => dns(table)(n), own, now });
    for (let i = 0; i < 3; i += 1) {
      await get();
      clock += 5_000;
    }
    expect((await get())!.size).toBe(0);
    await flush();
    table = { 'portal-api': ['172.18.0.5'], postgres: ['172.18.0.3'] };
    clock += 31_000;
    await get();
    await flush();
    expect((await get())!.has('172.18.0.3')).toBe(true);
  });

  it('completes when the list finishes before the bound', async () => {
    let table: Record<string, string[] | string> = { 'portal-api': 'ETIMEOUT' };
    const get = createStackResolver({ resolve: (n) => dns(table)(n), own, now });
    expect(await get()).toBeNull();
    table = { 'portal-api': ['172.18.0.5'], postgres: ['172.18.0.3'] };
    clock += 5_000;
    expect((await get())!.has('172.18.0.3')).toBe(true);
  });

  it('takes a stack name that keeps failing as absent, after the same bound', async () => {
    const get = createStackResolver({
      resolve: (n) =>
        dns({ 'portal-api': ['172.18.0.5'], postgres: ['172.18.0.3'], nominatim: 'ESERVFAIL' })(n),
      own,
      now,
    });
    expect(await get()).toBeNull();
    clock += 5_000;
    expect(await get()).toBeNull();
    clock += 5_000;
    const set = await get();
    expect([...set!].sort()).toEqual(['172.18.0.3', '172.18.0.5']);
  });

  it('repeats the warning every 10 minutes while the list is unfinished', async () => {
    const warn = jest.fn();
    const get = createStackResolver({
      resolve: (n) => dns({ 'portal-api': ['172.18.0.5'], nominatim: 'ESERVFAIL' })(n),
      own,
      now,
      warn,
    });
    for (let i = 0; i < 3; i += 1) {
      await get();
      clock += 5_000;
    }
    expect(warn).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 3; i += 1) {
      clock += 31_000;
      await get();
      await flush();
    }
    expect(warn).toHaveBeenCalledTimes(1);
    clock += 600_000;
    await get();
    await flush();
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('resolveStackName', () => {
  const nx = Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
  const servfail = Object.assign(new Error('sf'), { code: 'ESERVFAIL' });

  it('uses the IPv4 answer when the IPv6 one is late', async () => {
    const out = await resolveStackName(
      { resolve4: async () => ['172.18.0.3'], resolve6: () => new Promise(() => undefined) },
      'postgres',
      20,
    );
    expect(out).toEqual([{ address: '172.18.0.3' }]);
  });

  it('uses the IPv4 answer when the IPv6 one fails', async () => {
    const out = await resolveStackName(
      { resolve4: async () => ['172.18.0.3'], resolve6: async () => Promise.reject(servfail) },
      'postgres',
      20,
    );
    expect(out).toEqual([{ address: '172.18.0.3' }]);
  });

  it('keeps the last IPv6 addresses when a later IPv6 answer is late or fails', async () => {
    const memory = new Map<string, string[]>();
    await resolveStackName(
      { resolve4: async () => ['172.18.0.3'], resolve6: async () => ['fd00::3'] },
      'postgres',
      20,
      memory,
    );
    const late = await resolveStackName(
      { resolve4: async () => ['172.18.0.3'], resolve6: () => new Promise(() => undefined) },
      'postgres',
      20,
      memory,
    );
    expect(late.map((a) => a.address)).toEqual(['172.18.0.3', 'fd00::3']);
    const failed = await resolveStackName(
      { resolve4: async () => ['172.18.0.3'], resolve6: async () => Promise.reject(servfail) },
      'postgres',
      20,
      memory,
    );
    expect(failed.map((a) => a.address)).toEqual(['172.18.0.3', 'fd00::3']);
  });

  it('forgets IPv6 addresses once the name has none', async () => {
    const memory = new Map<string, string[]>([['postgres', ['fd00::3']]]);
    const out = await resolveStackName(
      { resolve4: async () => ['172.18.0.3'], resolve6: async () => Promise.reject(nx) },
      'postgres',
      20,
      memory,
    );
    expect(out).toEqual([{ address: '172.18.0.3' }]);
    expect(memory.has('postgres')).toBe(false);
  });

  it('keeps an IPv6 answer that arrives within the grace', async () => {
    const out = await resolveStackName(
      { resolve4: async () => ['172.18.0.3'], resolve6: async () => ['fd00::3'] },
      'postgres',
      20,
    );
    expect(out.map((a) => a.address)).toEqual(['172.18.0.3', 'fd00::3']);
  });

  it('reports not found only when both lookups say so, and an error otherwise', async () => {
    await expect(
      resolveStackName(
        { resolve4: async () => Promise.reject(nx), resolve6: async () => Promise.reject(nx) },
        'x',
        20,
      ),
    ).rejects.toMatchObject({ code: 'ENOTFOUND' });
    await expect(
      resolveStackName(
        { resolve4: async () => Promise.reject(nx), resolve6: async () => Promise.reject(servfail) },
        'x',
        20,
      ),
    ).rejects.toMatchObject({ code: 'ESERVFAIL' });
  });
});

describe('before the stack addresses are known', () => {
  const none = currentHostDenials({}, {});
  const unknown = async () => null;

  it('refuses a new connection with a plain message', async () => {
    await expect(
      assertPostgisHost('db.example.org', async () => [{ address: '10.1.2.3' }], none, unknown),
    ).rejects.toThrow(/Try again in a moment/);
  });

  it('lets a saved connection carry on', async () => {
    const ask = (mode: 'new' | 'saved') =>
      new Promise<NodeJS.ErrnoException | null>((r) =>
        guardedPostgisLookup(mode, async () => [{ address: '10.1.2.3' }], () => none, unknown)(
          'db.example.org',
          {},
          (e) => r(e),
        ),
      );
    expect((await ask('new'))?.code).toBe('ESTACKPENDING');
    expect(await ask('saved')).toBeNull();
  });
});

describe('allow list and saved connections', () => {
  const stack = async () => new Set(['172.18.0.3']);
  const none = currentHostDenials({}, {});

  it('exempts a saved name from the stack rule only when listed', async () => {
    const lookup = async () => [{ address: '172.18.0.3' }];
    const ask = (d: ReturnType<typeof currentHostDenials>) =>
      new Promise<NodeJS.ErrnoException | null>((r) =>
        guardedPostgisLookup('saved', lookup, () => d, stack)('lan-db.example', {}, (e) => r(e)),
      );
    expect((await ask(none))?.code).toBe('EHOSTREFUSED');
    expect(await ask(currentHostDenials({ POSTGIS_LIVE_ALLOW_HOSTS: 'lan-db.example' }, {}))).toBeNull();
    expect(await ask(currentHostDenials({ POSTGIS_LIVE_ALLOW_HOSTS: '172.18.0.3' }, {}))).toBeNull();
  });

  it('never lets the allow list override the deny list or loopback', async () => {
    const d = currentHostDenials(
      { POSTGIS_LIVE_ALLOW_HOSTS: 'x.example,10.7.7.7,127.0.0.1', POSTGIS_LIVE_DENY_HOSTS: '10.7.7.7' },
      {},
    );
    const ask = (address: string) =>
      new Promise<NodeJS.ErrnoException | null>((r) =>
        guardedPostgisLookup('saved', async () => [{ address }], () => d, async () => new Set())(
          'x.example',
          {},
          (e) => r(e),
        ),
      );
    expect((await ask('10.7.7.7'))?.code).toBe('EHOSTREFUSED');
    expect((await ask('127.0.0.1'))?.code).toBe('EHOSTREFUSED');
  });

  it('stops a saved connection written as a stack container address', async () => {
    const socket = postgisGuardedStream('saved', '172.18.0.3', undefined, () => none, stack)();
    const code = await new Promise<string | undefined>((resolve) => {
      socket.once('error', (e: NodeJS.ErrnoException) => resolve(e.code));
      socket.connect(5432, '172.18.0.3');
    });
    socket.destroy();
    expect(code).toBe('EHOSTREFUSED');
  });
});
