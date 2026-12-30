// SPDX-License-Identifier: AGPL-3.0-or-later

import { samlCheckKey, samlNextKey, samlCheckTone, samlServiceProvider } from './saml-ui';

describe('SAML page helpers', () => {
  it('gives the identity team the three addresses', () => {
    expect(samlServiceProvider('https://auth.example.org/realms/gratis/', 'campus')).toEqual({
      acs: 'https://auth.example.org/realms/gratis/broker/campus/endpoint',
      entityId: 'https://auth.example.org/realms/gratis',
      metadata: 'https://auth.example.org/realms/gratis/broker/campus/endpoint/descriptor',
    });
  });
  it('shows every state but ok as needing attention', () => {
    expect(samlCheckTone('ok')).toBe('ok');
    expect(samlCheckTone('not_pinned')).toBe('warn');
    for (const s of ['changed', 'unsafe', 'missing_method'] as const) expect(samlCheckTone(s)).toBe('bad');
  });
  it('has a message for each state', () => {
    const keys = (['ok', 'changed', 'unsafe', 'missing_method', 'not_pinned'] as const).map(samlCheckKey);
    expect(new Set(keys).size).toBe(5);
  });
  it('says what to do next only when something is wrong', () => {
    expect(samlNextKey('ok')).toBeNull();
    expect(samlNextKey('changed')).not.toBeNull();
    expect(samlNextKey('unsafe')).not.toBeNull();
  });
});
