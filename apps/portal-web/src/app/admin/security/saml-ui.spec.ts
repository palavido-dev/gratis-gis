// SPDX-License-Identifier: AGPL-3.0-or-later

import { samlCheckKey, samlDefaultPreset, samlMissing, samlNeedsAttention, samlNextKey, type SamlCheck, samlCheckTone, samlServiceProvider, samlReplaceOutcome, samlCertDiff } from './saml-ui';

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

describe('replace metadata answers', () => {
  const facts = (id: string, fp: string) => ({ entityId: id, signOnUrl: 'https://idp/sso', certificates: [{ fingerprint: fp, notAfter: '2030-01-01T00:00:00.000Z' }] });
  it('reads a finished replacement, with its warnings and how many were signed out', () => {
    expect(samlReplaceOutcome(true, { ok: true, warnings: ['a', 3] })).toEqual({ kind: 'done', warnings: ['a'], signedOut: null });
    expect(samlReplaceOutcome(true, { ok: true, warnings: [], signedOut: 4, signOutFailed: 1 })).toEqual({ kind: 'done', warnings: [], signedOut: { total: 4, failed: 1 } });
  });
  it('reads the preview to compare, which changes nothing until the digest is sent back', () => {
    const body = { ok: false, needsConfirm: true, digest: 'abc', entityIdChanged: false, required: true, current: facts('x', 'f1'), next: facts('x', 'f2'), warnings: [] };
    expect(samlReplaceOutcome(true, body)).toEqual({ kind: 'confirm', digest: 'abc', entityIdChanged: false, required: true, current: facts('x', 'f1'), next: facts('x', 'f2'), warnings: [] });
    expect(samlReplaceOutcome(true, { ...body, digest: '' })).toEqual({ kind: 'error', message: null });
    expect(samlReplaceOutcome(true, { ...body, next: null })).toEqual({ kind: 'error', message: null });
  });
  it('marks new certificates and lists the ones that go away', () => {
    const d = samlCertDiff(
      [{ fingerprint: 'a', notAfter: 'x' }, { fingerprint: 'b', notAfter: 'x' }],
      [{ fingerprint: 'b', notAfter: 'x' }, { fingerprint: 'c', notAfter: 'y' }],
    );
    expect(d.next).toEqual([{ fingerprint: 'b', notAfter: 'x', isNew: false }, { fingerprint: 'c', notAfter: 'y', isNew: true }]);
    expect(d.removed).toEqual([{ fingerprint: 'a', notAfter: 'x' }]);
  });
  it('reads an error message, or none', () => {
    expect(samlReplaceOutcome(false, { message: 'No.' })).toEqual({ kind: 'error', message: 'No.' });
    expect(samlReplaceOutcome(false, null)).toEqual({ kind: 'error', message: null });
    expect(samlReplaceOutcome(true, { ok: false })).toEqual({ kind: 'error', message: null });
  });
});
