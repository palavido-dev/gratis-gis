// SPDX-License-Identifier: AGPL-3.0-or-later
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { NEW_API_KEY_DEFAULTS, parseCustomExpiryDays } from './api-key-defaults';

describe('new API key defaults', () => {
  it('start read only with a bounded expiry', () => {
    expect(NEW_API_KEY_DEFAULTS.readOnly).toBe(true);
    expect(NEW_API_KEY_DEFAULTS.expiryDays).toBe(90);
  });

  it('are what the API keys form uses', () => {
    const form = readFileSync(
      join(__dirname, '../app/settings/api-keys/api-keys-manager.tsx'),
      'utf8',
    );
    expect(form).toContain('useState<boolean>(NEW_API_KEY_DEFAULTS.readOnly)');
  });
});

describe('parseCustomExpiryDays', () => {
  it('accepts whole days from 1 to 730', () => {
    expect(parseCustomExpiryDays('1')).toBe(1);
    expect(parseCustomExpiryDays(' 14 ')).toBe(14);
    expect(parseCustomExpiryDays('730')).toBe(730);
  });

  it('rejects empty, zero, negative, fractional, out of range and non-numeric text', () => {
    for (const bad of ['', ' ', '0', '-3', '1.5', '731', '1e2', 'abc']) {
      expect(parseCustomExpiryDays(bad)).toBeNull();
    }
  });
});
