// SPDX-License-Identifier: AGPL-3.0-or-later
import { ReadinessService, baseUrlOnly } from './readiness.service.js';

function service(counts: { stuck: number; running: number }) {
  const prisma = {
    $queryRaw: jest.fn(async () => [{ '?column?': 1 }]),
    importJob: {
      count: jest.fn(async ({ where }: { where: { status: string } }) =>
        where.status === 'queued' ? counts.stuck : counts.running,
      ),
    },
  };
  return new ReadinessService(prisma as never);
}

describe('ReadinessService queue check', () => {
  const ping = (svc: ReadinessService) =>
    (svc as unknown as { pingQueue(): Promise<string> }).pingQueue();

  it('is ok with nothing waiting', async () => {
    expect(await ping(service({ stuck: 0, running: 0 }))).toBe('ok');
  });

  it('is down when imports wait and nothing runs', async () => {
    expect(await ping(service({ stuck: 2, running: 0 }))).toBe('down');
  });

  it('is ok when imports wait behind a running one', async () => {
    expect(await ping(service({ stuck: 2, running: 1 }))).toBe('ok');
  });
});

describe('ReadinessService identity check', () => {
  it('defaults to the gratis-gis realm', async () => {
    const saved = { url: process.env.KEYCLOAK_URL, realm: process.env.KEYCLOAK_REALM };
    process.env.KEYCLOAK_URL = 'http://keycloak:8080';
    delete process.env.KEYCLOAK_REALM;
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async (url: string) => {
      seen.push(String(url));
      return new Response('{}', { status: 200 });
    }) as never;
    try {
      await service({ stuck: 0, running: 0 }).check();
    } finally {
      globalThis.fetch = realFetch;
      if (saved.url === undefined) delete process.env.KEYCLOAK_URL;
      else process.env.KEYCLOAK_URL = saved.url;
      if (saved.realm !== undefined) process.env.KEYCLOAK_REALM = saved.realm;
    }
    expect(seen.some((u) => u.includes('/realms/gratis-gis/'))).toBe(true);
  });
});

describe('baseUrlOnly', () => {
  it('keeps a base path such as /auth and drops trailing slashes', () => {
    expect(baseUrlOnly('https://gis.example.org/auth')).toBe('https://gis.example.org/auth');
    expect(baseUrlOnly('https://gis.example.org/auth/')).toBe('https://gis.example.org/auth');
  });

  it('returns the bare origin when there is no path', () => {
    expect(baseUrlOnly('http://keycloak:8080')).toBe('http://keycloak:8080');
    expect(baseUrlOnly('http://keycloak:8080/')).toBe('http://keycloak:8080');
  });

  it('rejects credentials and invalid values', () => {
    expect(baseUrlOnly('http://u:p@keycloak:8080/auth')).toBeNull();
    expect(baseUrlOnly('nope')).toBeNull();
    expect(baseUrlOnly(undefined)).toBeNull();
  });

  it('drops query and fragment', () => {
    expect(baseUrlOnly('https://h/auth?x=1#y')).toBe('https://h/auth');
  });
});

describe('ReadinessService identity check with a base path', () => {
  it('requests the discovery document under /auth', async () => {
    const saved = process.env.KEYCLOAK_URL;
    process.env.KEYCLOAK_URL = 'http://keycloak:8080/auth';
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = jest.fn(async (url: string) => {
      seen.push(String(url));
      return new Response('{}', { status: 200 });
    }) as never;
    try {
      const out = await service({ stuck: 0, running: 0 }).check();
      expect(out.identity).toBe('ok');
    } finally {
      globalThis.fetch = realFetch;
      if (saved === undefined) delete process.env.KEYCLOAK_URL;
      else process.env.KEYCLOAK_URL = saved;
    }
    expect(seen).toContain('http://keycloak:8080/auth/realms/gratis-gis/.well-known/openid-configuration');
  });
});

describe('ReadinessService object store check with an outside store', () => {
  const run = async (checkBucket: () => Promise<boolean>) => {
    const saved = process.env.STORAGE_MODE;
    process.env.STORAGE_MODE = 'external';
    try {
      const svc = new ReadinessService(
        { $queryRaw: jest.fn(async () => [{}]), importJob: { count: jest.fn(async () => 0) } } as never,
        { checkBucket } as never,
      );
      return (await svc.check()).objectStore;
    } finally {
      if (saved === undefined) delete process.env.STORAGE_MODE;
      else process.env.STORAGE_MODE = saved;
    }
  };

  it('is ok when the bucket answers', async () => {
    expect(await run(async () => true)).toBe('ok');
  });

  it('is down when it does not, or the check throws', async () => {
    expect(await run(async () => false)).toBe('down');
    expect(
      await run(async () => {
        throw new Error('boom');
      }),
    ).toBe('down');
  });
});
