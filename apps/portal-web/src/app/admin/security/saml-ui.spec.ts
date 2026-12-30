// SPDX-License-Identifier: AGPL-3.0-or-later

import { samlSignOutActive, samlCheckKey, samlDefaultPreset, samlMissing, samlNeedsAttention, samlNextKey, type SamlCheck, samlCheckTone, samlServiceProvider, samlReplaceOutcome, samlCertDiff } from './saml-ui';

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
  it('reads a finished replacement, with its warnings and whether the sign-out was queued', () => {
    expect(samlReplaceOutcome(true, { ok: true, warnings: ['a', 3] })).toEqual({ kind: 'done', warnings: ['a'], signOutError: false, signOutUnavailable: false });
    expect(samlReplaceOutcome(true, { ok: true, warnings: [], signOutQueued: true })).toEqual({ kind: 'done', warnings: [], signOutError: false, signOutUnavailable: false });
  });
  it('flags a sign-out that could not be queued, or is not available, after the replace went through', () => {
    expect(samlReplaceOutcome(true, { ok: true, warnings: [], signOutError: true })).toEqual({ kind: 'done', warnings: [], signOutError: true, signOutUnavailable: false });
    expect(samlReplaceOutcome(true, { ok: true, warnings: [], signOutError: true, signOutUnavailable: true })).toMatchObject({ signOutError: true, signOutUnavailable: true });
  });
  it('keeps looking while the background sign-out waits or runs, and stops when it is done or none was asked for', () => {
    const so = (state: 'waiting' | 'running' | 'stalled' | 'done') => ({ signOut: { state, requestedAt: 'x', total: 5, done: 1, failed: 0 } });
    expect(samlSignOutActive(so('waiting'))).toBe(true);
    expect(samlSignOutActive(so('running'))).toBe(true);
    expect(samlSignOutActive(so('stalled'))).toBe(true);
    expect(samlSignOutActive(so('done'))).toBe(false);
    expect(samlSignOutActive({ signOut: null })).toBe(false);
    expect(samlSignOutActive(undefined)).toBe(false);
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

describe('certificate states', () => {
  const now = new Date('2026-12-30T12:00:00Z');
  const day = (n: number) => new Date(now.getTime() + n * 86_400_000).toISOString();
  it('tells valid, soon, week and ended apart', async () => {
    const { samlCertState } = await import('./saml-ui');
    expect(samlCertState(day(90), now).state).toBe('ok');
    expect(samlCertState(day(20), now).state).toBe('soon');
    expect(samlCertState(day(5), now).state).toBe('week');
    expect(samlCertState(day(-1), now).state).toBe('ended');
  });
  it('judges a method by the certificate that ends last', async () => {
    const { samlCertsTone, samlCertsNeedAttention } = await import('./saml-ui');
    expect(samlCertsTone([{ notAfter: day(-5) }, { notAfter: day(200) }], now)).toBe('ok');
    expect(samlCertsTone([{ notAfter: day(-5) }, { notAfter: day(-1) }], now)).toBe('bad');
    expect(samlCertsTone([{ notAfter: day(3) }], now)).toBe('warn');
    expect(samlCertsNeedAttention({ certificates: [{ fingerprint: 'a', notAfter: day(300) }], certWatch: { hasAddress: true, lastFetchOkAt: null, unreachableSince: null, pending: { fresh: [], gone: ['x'], entityChanged: false, seenAt: null, digest: 'd' } } }, now)).toBe(true);
    expect(samlCertsNeedAttention({ certificates: [{ fingerprint: 'a', notAfter: day(300) }] }, now)).toBe(false);
  });
});

describe('certificates that start later', () => {
  const now = new Date('2026-12-30T12:00:00Z');
  it('does not count one that starts later as keeping sign-in working', async () => {
    const { samlCertState, samlCertsTone } = await import('./saml-ui');
    expect(samlCertState('2100-01-01T00:00:00Z', now, '2099-01-01T00:00:00Z').state).toBe('later');
    expect(samlCertsTone([{ notAfter: '2100-01-01T00:00:00Z', notBefore: '2099-01-01T00:00:00Z' }], now)).toBe('bad');
    expect(samlCertsTone([{ notAfter: '2100-01-01T00:00:00Z', notBefore: '2099-01-01T00:00:00Z' }, { notAfter: '2030-01-01T00:00:00Z', notBefore: '2020-01-01T00:00:00Z' }], now)).toBe('ok');
  });
});

describe('how people are recognised', () => {
  it('sends the listed attribute names, nothing for the usual ID, and refuses an email or a blank name', async () => {
    const { samlIdentifyValue, samlLooksLikeEmail, samlIdentifyLabelKey } = await import('./saml-ui');
    expect(samlIdentifyValue('nameid', '')).toBeNull();
    expect(samlIdentifyValue('pairwise-id', '')).toBe('urn:oasis:names:tc:SAML:attribute:pairwise-id');
    expect(samlIdentifyValue('eduPersonPrincipalName', '')).toBe('urn:oid:1.3.6.1.4.1.5923.1.1.1.6');
    expect(samlIdentifyValue('other', '  customId ')).toBe('customId');
    expect(samlIdentifyValue('other', '')).toBeUndefined();
    expect(samlIdentifyValue('other', 'mail')).toBeUndefined();
    expect(samlIdentifyValue('other', 'a b')).toBeUndefined();
    expect(samlLooksLikeEmail('urn:oid:0.9.2342.19200300.100.1.3')).toBe(true);
    expect(samlIdentifyLabelKey('urn:oasis:names:tc:SAML:attribute:subject-id')).toBe('adminSignIn.samlIdentifySubject');
    expect(samlIdentifyLabelKey('customId')).toBeNull();
  });
});
