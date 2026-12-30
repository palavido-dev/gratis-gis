// SPDX-License-Identifier: AGPL-3.0-or-later
import type { PrismaService } from '../prisma/prisma.service.js';
import { ProviderCheckSettingsService } from './provider-check-settings.service.js';

describe('ProviderCheckSettingsService.samlAliases', () => {
  function build(pins: string[]) {
    const prisma = { providerSamlPin: { findMany: jest.fn(async () => pins.map((alias) => ({ alias }))) } } as unknown as PrismaService;
    return new ProviderCheckSettingsService(prisma);
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('is the pins plus the SAML methods Keycloak holds, so a hand-made one is limited too', async () => {
    const s = build(['saml-a']);
    s.setSamlLister(async () => ['saml-hand']);
    expect([...(await s.samlAliases('o'))].sort()).toEqual(['saml-a', 'saml-hand']);
  });

  it('is only the pins when no list is set, or the list cannot be read at first', async () => {
    const a = build(['saml-a']);
    expect([...(await a.samlAliases('o'))]).toEqual(['saml-a']);
    const b = build(['saml-a']);
    b.setSamlLister(async () => {
      throw new Error('down');
    });
    expect([...(await b.samlAliases('o'))]).toEqual(['saml-a']);
  });

  it('asks Keycloak at most every 5 minutes, and keeps the last known list when it cannot be read', async () => {
    const s = build([]);
    let fail = false;
    const lister = jest.fn(async () => {
      if (fail) throw new Error('down');
      return ['saml-hand'];
    });
    s.setSamlLister(lister);
    await s.samlAliases('o');
    jest.advanceTimersByTime(60_000);
    await s.samlAliases('o');
    expect(lister).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(5 * 60_000);
    fail = true;
    expect([...(await s.samlAliases('o'))]).toEqual(['saml-hand']);
    jest.advanceTimersByTime(60_000);
    expect([...(await s.samlAliases('o'))]).toEqual(['saml-hand']);
  });
});
