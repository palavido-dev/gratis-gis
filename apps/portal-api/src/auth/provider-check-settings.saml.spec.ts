// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PrismaService } from '../prisma/prisma.service.js';
import { ProviderCheckSettingsService } from './provider-check-settings.service.js';

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('ProviderCheckSettingsService.samlSignedOutAt', () => {
  it('reads the sign-out time of a method, null for none, and forgets it on invalidateSaml', async () => {
    const at = new Date('2026-12-30T10:00:00Z');
    let rows: Array<{ alias: string; signedOutAt: Date }> = [{ alias: 'a', signedOutAt: at }];
    const prisma = {
      providerSamlPin: { findMany: jest.fn(async () => [{ alias: 'a' }, { alias: 'b' }]) },
      providerSamlSignOut: { findMany: jest.fn(async () => rows) },
    } as unknown as PrismaService;
    const s = new ProviderCheckSettingsService(prisma);
    expect(await s.samlSignedOutAt('o', 'a')).toEqual(at);
    expect(await s.samlSignedOutAt('o', 'b')).toBeNull();
    rows = [{ alias: 'a', signedOutAt: new Date('2026-12-30T11:00:00Z') }];
    expect(await s.samlSignedOutAt('o', 'a')).toEqual(at);
    s.invalidateSaml();
    expect(await s.samlSignedOutAt('o', 'a')).toEqual(new Date('2026-12-30T11:00:00Z'));
  });
});

describe('ProviderCheckSettingsService.samlAliases', () => {
  function build(pins: string[]) {
    const prisma = { providerSamlPin: { findMany: jest.fn(async () => pins.map((alias) => ({ alias }))) }, providerSamlSignOut: { findMany: jest.fn(async () => []) } } as unknown as PrismaService;
    return new ProviderCheckSettingsService(prisma);
  }

  beforeEach(() => {
    jest.useFakeTimers();
    process.env.GRATIS_SAML = 'on';
  });
  afterEach(() => {
    jest.useRealTimers();
    delete process.env.GRATIS_SAML;
  });

  it('is the pins plus the SAML methods Keycloak held at the last read, so a hand-made one is limited too', async () => {
    const s = build(['saml-a']);
    s.setSamlLister(async () => ['saml-hand']);
    await flush();
    expect([...(await s.samlAliases('o'))].sort()).toEqual(['saml-a', 'saml-hand']);
  });

  it('never makes a request wait for Keycloak: a hanging read leaves the pins as the answer', async () => {
    const s = build(['saml-a']);
    s.setSamlLister(() => new Promise<string[]>(() => undefined));
    expect([...(await s.samlAliases('o'))]).toEqual(['saml-a']);
    jest.advanceTimersByTime(10 * 60_000);
    expect([...(await s.samlAliases('o'))]).toEqual(['saml-a']);
  });

  it('runs one read at a time, and keeps the last known list when a refresh fails', async () => {
    const s = build([]);
    let fail = false;
    let calls = 0;
    s.setSamlLister(async () => {
      calls += 1;
      if (fail) throw new Error('down');
      return ['saml-hand'];
    });
    await flush();
    expect(calls).toBe(1);
    jest.advanceTimersByTime(6 * 60_000);
    fail = true;
    // Several requests at once start only one refresh.
    await Promise.all([s.samlAliases('o'), s.samlAliases('p'), s.samlAliases('q')]);
    await flush();
    expect(calls).toBe(2);
    expect([...(await s.samlAliases('o'))]).toEqual(['saml-hand']);
    // The next try waits the full interval, not seconds.
    jest.advanceTimersByTime(60_000);
    await s.samlAliases('r');
    await flush();
    expect(calls).toBe(2);
  });

  it('reads nothing while SAML is off and no pinned SAML method is known', async () => {
    delete process.env.GRATIS_SAML;
    const lister = jest.fn(async () => ['saml-hand']);
    const none = build([]);
    none.setSamlLister(lister);
    await none.samlAliases('o');
    await flush();
    expect(lister).not.toHaveBeenCalled();
    // A pinned method means SAML exists here, so the list is read (in the background).
    const some = build(['saml-a']);
    some.setSamlLister(lister);
    await some.samlAliases('o');
    await flush();
    expect(lister).toHaveBeenCalledTimes(1);
  });
});
