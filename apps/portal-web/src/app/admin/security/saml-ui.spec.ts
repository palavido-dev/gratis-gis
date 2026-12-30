// SPDX-License-Identifier: AGPL-3.0-or-later

import { samlCheckKey, samlDefaultPreset, samlMissing, samlNeedsAttention, samlNextKey, type SamlCheck, samlCheckTone, samlServiceProvider } from './saml-ui';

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
  const c = (alias: string, state: SamlCheck['state']): SamlCheck => ({ alias, state, problems: [], entityId: null, preset: null });
  it('lists methods needing attention and pins with no method', () => {
    const checks = [c('a', 'ok'), c('b', 'changed'), c('c', 'missing_method'), c('d', 'not_pinned')];
    expect([...samlNeedsAttention(checks)].sort()).toEqual(['b', 'c', 'd']);
    expect(samlMissing(checks)).toEqual(['c']);
  });
  it('offers Entra for a method that requires signed assertions', () => {
    expect(samlDefaultPreset({ signedAssertions: true })).toBe('entra');
    expect(samlDefaultPreset({ signedAssertions: false })).toBe('other');
    expect(samlDefaultPreset({})).toBe('other');
  });
  it('shows the ID Keycloak reports when there is one', () => {
    expect(samlServiceProvider('https://a.example.org/realms/r', 'x', 'https://real.example.org/realms/r')?.entityId).toBe('https://real.example.org/realms/r');
  });
  it('gives no service provider values when the sign-in address is unknown', () => {
    expect(samlServiceProvider('', 'campus')).toBeNull();
  });
});
