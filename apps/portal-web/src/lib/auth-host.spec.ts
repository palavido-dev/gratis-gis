// SPDX-License-Identifier: AGPL-3.0-or-later
import { decideSignInOrigin } from './auth-origin';

const multi = {
  GRATIS_TENANCY: 'multi',
  CLOUD_BASE_DOMAIN: 'cloud.test',
} as unknown as NodeJS.ProcessEnv;

describe('sign-in when routed by address', () => {
  it('lets an org address and the shared address start sign-in and nothing else', () => {
    expect(decideSignInOrigin('acme.cloud.test', multi).allowed).toBe(true);
    expect(decideSignInOrigin('app.cloud.test', multi).allowed).toBe(true);
    expect(decideSignInOrigin('auth.cloud.test', multi).allowed).toBe(false);
    expect(decideSignInOrigin('cloud.test', multi).allowed).toBe(false);
    expect(decideSignInOrigin('evil.example', multi).allowed).toBe(false);
  });

  it('is unchanged on a one-org install', () => {
    const env = { NEXTAUTH_URL: 'https://portal.example.org' } as unknown as NodeJS.ProcessEnv;
    expect(decideSignInOrigin('portal.example.org', env).allowed).toBe(true);
    expect(decideSignInOrigin('acme.cloud.test', env).allowed).toBe(false);
  });
});

describe('the session cookie and the address', () => {
  const prev = { ...process.env };
  afterEach(() => {
    process.env = { ...prev };
    jest.resetModules();
  });

  it('has no org check at sign-in, pins no address, and keeps cookies host-only', async () => {
    process.env.GRATIS_TENANCY = 'multi';
    process.env.CLOUD_BASE_DOMAIN = 'cloud.test';
    process.env.NEXTAUTH_URL = 'https://pinned.example';
    const { authOptionsForHost, authOptions } = await import('./auth');
    // A pinned URL would stop each org having its own address.
    expect(process.env.NEXTAUTH_URL).toBeUndefined();
    expect(process.env.AUTH_TRUST_HOST).toBe('true');
    // Any login may sign in at any address: membership is the API's
    // answer on each request, not a claim in the token.
    expect(authOptionsForHost('acme')).toBe(authOptions);
    expect(authOptions.callbacks!.signIn).toBeUndefined();
    // Cookies: host-only. None sets a Domain, so a session at one org
    // address is never sent to another.
    const c = authOptions.cookies!;
    for (const k of ['sessionToken', 'callbackUrl', 'csrfToken'] as const) {
      expect(c[k]!.options).not.toHaveProperty('domain');
      expect(c[k]!.options!.secure).toBe(true);
    }
    expect(c.csrfToken!.name.startsWith('__Host-')).toBe(true);
    expect(authOptionsForHost(null)).toBe(authOptions);
  });
});
