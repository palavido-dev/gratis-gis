// SPDX-License-Identifier: AGPL-3.0-or-later
import { expiryBadge, expiryText, type SecretExpiry } from './secret-expiry-ui';

const t = (key: string, params?: Record<string, string | number>) => `${key}|${params?.date ?? ''}|${params?.days ?? ''}`;
const e = (daysLeft: number, state: SecretExpiry['state']): SecretExpiry => ({ expiresOn: '2027-02-10', daysLeft, state });

describe('expiryText', () => {
  it('says how long is left, in the singular and plural, today, and after the end', () => {
    expect(expiryText(t, e(42, 'ok'))).toBe('adminSignIn.expLeft|2027-02-10|42');
    expect(expiryText(t, e(1, 'week'))).toBe('adminSignIn.expLeftOne|2027-02-10|');
    expect(expiryText(t, e(0, 'week'))).toBe('adminSignIn.expToday|2027-02-10|');
    expect(expiryText(t, e(-3, 'expired'))).toBe('adminSignIn.expEnded|2027-02-10|');
  });
});

describe('expiryBadge', () => {
  it('shows nothing before 30 days, amber from 30 days, red once ended', () => {
    expect(expiryBadge(t, null)).toBeNull();
    expect(expiryBadge(t, e(60, 'ok'))).toBeNull();
    expect(expiryBadge(t, e(30, 'soon'))?.tone).toBe('warn');
    expect(expiryBadge(t, e(5, 'week'))?.tone).toBe('warn');
    expect(expiryBadge(t, e(-1, 'expired'))).toEqual({ tone: 'bad', text: 'adminSignIn.expBadgeEnded|2027-02-10|' });
  });
});
