// SPDX-License-Identifier: AGPL-3.0-or-later
import { t } from './index';
import type { SupportedLocale } from './locales';

const SUPPORTED_LOCALES: SupportedLocale[] = ['en', 'es', 'pt-BR', 'fr', 'de'];

// One pipe must not read as "1 pipes", in any language the portal ships.
const KEYS = [
  'network.trace.summary',
  'network.check.pipeCount',
  'network.check.linksApplied',
  'network.trace.customersUncounted',
] as const;

describe('network count wording', () => {
  it('uses the singular for one and the plural for several, in every locale', () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const key of KEYS) {
        const one = t(key, { count: 1, shown: '1', length: '151' }, locale);
        const many = t(key, { count: 2, shown: '2', length: '151' }, locale);
        expect(one).not.toContain('plural');
        expect(one).not.toBe(many);
        expect(one).not.toMatch(/[{}]/);
        expect(many).not.toMatch(/[{}]/);
      }
    }
  });

  it('reads "1 pipe, 151 m" in English', () => {
    expect(t('network.trace.summary', { count: 1, shown: '1', length: '151' }, 'en')).toBe('1 pipe, 151 m');
    expect(t('network.trace.summary', { count: 2, shown: '2', length: '151' }, 'en')).toBe('2 pipes, 151 m');
    expect(t('network.check.pipeCount', { count: 1234, shown: '1,234' }, 'en')).toBe('1,234 pipes.');
  });
});
