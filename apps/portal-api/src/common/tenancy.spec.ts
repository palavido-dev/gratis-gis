// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  assertTenancyConfig,
  isMultiTenant,
  logTenancyMode,
  resetTenancyModeForTests,
  tenancyMode,
} from './tenancy.js';

describe('tenancy mode', () => {
  const saved = process.env.GRATIS_TENANCY;

  afterEach(() => {
    if (saved === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = saved;
    resetTenancyModeForTests();
  });

  function modeFor(value: string | undefined) {
    if (value === undefined) delete process.env.GRATIS_TENANCY;
    else process.env.GRATIS_TENANCY = value;
    resetTenancyModeForTests();
    return tenancyMode();
  }

  it('is single when unset, empty or single', () => {
    expect(modeFor(undefined)).toBe('single');
    expect(modeFor('')).toBe('single');
    expect(modeFor('  ')).toBe('single');
    expect(modeFor(' Single ')).toBe('single');
    expect(isMultiTenant()).toBe(false);
  });

  it('refuses any other value instead of falling back to single', () => {
    for (const bad of ['mutli', 'mult', 'true', '1', 'hosted']) {
      expect(() => modeFor(bad)).toThrow(/must be "single" or "multi"/);
    }
  });

  it('is multi for multi, ignoring case and surrounding space', () => {
    expect(modeFor('multi')).toBe('multi');
    expect(modeFor(' MULTI ')).toBe('multi');
    expect(isMultiTenant()).toBe(true);
  });

  it('is read once and kept until reset', () => {
    expect(modeFor('multi')).toBe('multi');
    process.env.GRATIS_TENANCY = 'single';
    expect(tenancyMode()).toBe('multi');
  });

  it('logs the mode', () => {
    const log = jest.fn();
    modeFor(undefined);
    expect(logTenancyMode({ log })).toBe('single');
    expect(log).toHaveBeenCalledWith('Tenancy mode: single');
  });

  describe('hosted-only settings', () => {
    it('are an error while the mode is single', () => {
      for (const key of ['CLOUD_BASE_DOMAIN', 'SYSTEM_DATABASE_URL', 'OPERATOR_API_TOKEN_SHA256']) {
        expect(() => assertTenancyConfig({ [key]: 'x' })).toThrow(new RegExp(`${key} is set`));
        expect(() => assertTenancyConfig({ GRATIS_TENANCY: 'single', [key]: 'x' })).toThrow(key);
      }
    });

    it('name every stray setting at once', () => {
      expect(() =>
        assertTenancyConfig({ CLOUD_BASE_DOMAIN: 'a.test', SYSTEM_DATABASE_URL: 'postgres://x' }),
      ).toThrow(/CLOUD_BASE_DOMAIN, SYSTEM_DATABASE_URL are set/);
    });

    it('pass with multi, and an empty value counts as unset', () => {
      expect(() =>
        assertTenancyConfig({
          GRATIS_TENANCY: 'multi',
          CLOUD_BASE_DOMAIN: 'a.test',
          SYSTEM_DATABASE_URL: 'postgres://x',
          OPERATOR_API_TOKEN_SHA256: 'abc',
        }),
      ).not.toThrow();
      expect(() => assertTenancyConfig({ SYSTEM_DATABASE_URL: '', CLOUD_BASE_DOMAIN: '  ' })).not.toThrow();
      expect(() => assertTenancyConfig({})).not.toThrow();
    });

    it('a typo is caught here too', () => {
      expect(() => assertTenancyConfig({ GRATIS_TENANCY: 'mutli' })).toThrow(/must be/);
    });
  });
});
