// SPDX-License-Identifier: AGPL-3.0-or-later
const safeFetchMock = jest.fn();
jest.mock('../common/net-guards.js', () => ({
  ...jest.requireActual('../common/net-guards.js'),
  safeFetch: (...args: unknown[]) => safeFetchMock(...args),
}));
jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async (host: string) =>
    host === 'internal.example'
      ? [{ address: '10.0.0.5', family: 4 }]
      : [{ address: '93.184.216.34', family: 4 }],
  ),
}));

import { BadRequestException } from '@nestjs/common';

import { assertAlias, assertPublicHttps, discoverOidc } from './oidc-url';

describe('assertPublicHttps', () => {
  it('accepts a public https URL', async () => {
    await expect(
      assertPublicHttps('https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize'),
    ).resolves.toContain('login.microsoftonline.com');
  });

  it('refuses http and link-local hosts', async () => {
    await expect(assertPublicHttps('http://login.example.com/authorize')).rejects.toThrow(
      BadRequestException,
    );
    await expect(assertPublicHttps('https://169.254.169.254/latest')).rejects.toThrow(
      BadRequestException,
    );
    await expect(assertPublicHttps('https://localhost/auth')).rejects.toThrow(BadRequestException);
  });

  it.each([
    'https://localhost./auth',
    'https://[::ffff:127.0.0.1]/auth',
    'https://[::ffff:169.254.169.254]/token',
    'https://169.254.1.1/token',
    'https://[fd00::1]/token',
    'https://100.64.0.1/token',
    'https://keycloak:8443/token',
    'https://internal.example/token',
  ])('refuses %s', async (url) => {
    await expect(assertPublicHttps(url)).rejects.toThrow(BadRequestException);
  });
});

describe('assertAlias', () => {
  it('lowercases a valid alias', () => {
    expect(assertAlias('Entra')).toBe('entra');
  });
});

describe('OIDC_ALLOWED_HOSTS', () => {
  const saved = process.env.OIDC_ALLOWED_HOSTS;
  afterEach(() => {
    if (saved === undefined) delete process.env.OIDC_ALLOWED_HOSTS;
    else process.env.OIDC_ALLOWED_HOSTS = saved;
  });

  it('lets a listed private host through, and only that host', async () => {
    process.env.OIDC_ALLOWED_HOSTS = 'internal.example, authentik';
    await expect(assertPublicHttps('https://internal.example/token')).resolves.toContain(
      'internal.example',
    );
    await expect(assertPublicHttps('https://authentik/application/o/token/')).resolves.toContain(
      'authentik',
    );
    await expect(assertPublicHttps('https://10.1.2.3/token')).rejects.toThrow(
      BadRequestException,
    );
    await expect(assertPublicHttps('https://169.254.169.254/latest')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('still requires https for a listed host', async () => {
    process.env.OIDC_ALLOWED_HOSTS = 'internal.example';
    await expect(assertPublicHttps('http://internal.example/token')).rejects.toThrow(
      BadRequestException,
    );
  });

  it('refuses private hosts when the list is empty', async () => {
    delete process.env.OIDC_ALLOWED_HOSTS;
    await expect(assertPublicHttps('https://internal.example/token')).rejects.toThrow(
      BadRequestException,
    );
  });
});

describe('discoverOidc', () => {
  beforeEach(() => safeFetchMock.mockReset());

  const doc = (body: unknown, status = 200) =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

  it('adds the well-known path to an issuer address and returns both endpoints', async () => {
    safeFetchMock.mockResolvedValue(
      doc({
        authorization_endpoint: 'https://login.example.com/authorize',
        token_endpoint: 'https://login.example.com/token',
      }),
    );
    await expect(discoverOidc('https://login.example.com/realm/')).resolves.toEqual({
      authorizationUrl: 'https://login.example.com/authorize',
      tokenUrl: 'https://login.example.com/token',
    });
    expect(safeFetchMock.mock.calls[0]![0]).toBe(
      'https://login.example.com/realm/.well-known/openid-configuration',
    );
  });

  it('accepts the full well-known address', async () => {
    safeFetchMock.mockResolvedValue(
      doc({
        authorization_endpoint: 'https://login.example.com/a',
        token_endpoint: 'https://login.example.com/t',
      }),
    );
    await discoverOidc('https://login.example.com/.well-known/openid-configuration');
    expect(safeFetchMock.mock.calls[0]![0]).toBe(
      'https://login.example.com/.well-known/openid-configuration',
    );
  });

  it('refuses a document that points an endpoint at a private host', async () => {
    safeFetchMock.mockResolvedValue(
      doc({
        authorization_endpoint: 'https://login.example.com/a',
        token_endpoint: 'https://internal.example/t',
      }),
    );
    await expect(discoverOidc('https://login.example.com')).rejects.toThrow(BadRequestException);
  });

  it('refuses an address the form would refuse, without fetching', async () => {
    await expect(discoverOidc('https://localhost')).rejects.toThrow(BadRequestException);
    await expect(discoverOidc('http://login.example.com')).rejects.toThrow(BadRequestException);
    expect(safeFetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['not json', doc('<html>')],
    ['a missing endpoint', doc({ authorization_endpoint: 'https://login.example.com/a' })],
    ['an error status', doc({}, 404)],
  ])('rejects %s', async (_name, res) => {
    safeFetchMock.mockResolvedValue(res);
    await expect(discoverOidc('https://login.example.com')).rejects.toThrow(BadRequestException);
  });

  it('refuses a chunked body over the cap, and asks safeFetch to enforce it', async () => {
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        // Never ends on its own: the reader must stop it.
        sent += 1;
        controller.enqueue(chunk);
        if (sent > 1000) controller.close();
      },
    });
    safeFetchMock.mockResolvedValue(new Response(body, { status: 200 }));
    await expect(discoverOidc('https://login.example.com')).rejects.toThrow(BadRequestException);
    expect(sent).toBeLessThan(10);
    expect(safeFetchMock.mock.calls[0]![2]).toEqual({ maxBytes: 256 * 1024 });
  });

  it('turns a failed fetch into a clear refusal', async () => {
    safeFetchMock.mockRejectedValue(new Error('boom'));
    await expect(discoverOidc('https://login.example.com')).rejects.toThrow(BadRequestException);
  });
});

describe('discoverOidc on a listed host', () => {
  const saved = process.env.OIDC_ALLOWED_HOSTS;
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    process.env.OIDC_ALLOWED_HOSTS = 'internal.example';
    safeFetchMock.mockReset();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    if (saved === undefined) delete process.env.OIDC_ALLOWED_HOSTS;
    else process.env.OIDC_ALLOWED_HOSTS = saved;
  });

  it('uses plain fetch with redirects refused and returns the endpoints', async () => {
    const fetchMock = jest.fn(async () =>
      new Response(
        JSON.stringify({
          authorization_endpoint: 'https://internal.example/authorize',
          token_endpoint: 'https://internal.example/token',
        }),
        { status: 200 },
      ),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(discoverOidc('https://internal.example')).resolves.toEqual({
      authorizationUrl: 'https://internal.example/authorize',
      tokenUrl: 'https://internal.example/token',
    });
    expect(safeFetchMock).not.toHaveBeenCalled();
    expect((fetchMock.mock.calls[0] as unknown[])[1]).toMatchObject({ redirect: 'error' });
  });

  it('refuses an oversize body without buffering it all', async () => {
    const chunk = new Uint8Array(64 * 1024);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        controller.enqueue(chunk);
        if (sent > 1000) controller.close();
      },
    });
    globalThis.fetch = jest.fn(async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
    await expect(discoverOidc('https://internal.example')).rejects.toThrow(BadRequestException);
    expect(sent).toBeLessThan(10);
  });
});
