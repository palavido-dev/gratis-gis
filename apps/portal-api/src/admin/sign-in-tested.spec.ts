// SPDX-License-Identifier: AGPL-3.0-or-later
import { acceptedSinceChange, signedInAfterChange } from './sign-in-tested.js';

const T = '2026-12-28T10:00:00.000Z';
const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);

describe('signedInAfterChange', () => {
  it('is false when the sign-in came through another method or a password', () => {
    expect(signedInAfterChange({ signedInVia: 'google', signedInAt: secs(T) }, 'entra', null)).toBe(false);
    expect(signedInAfterChange({ signedInVia: null, signedInAt: secs(T) }, 'entra', null)).toBe(false);
  });
  it('is true through the method when nothing changed', () => {
    expect(signedInAfterChange({ signedInVia: 'entra', signedInAt: 1 }, 'entra', null)).toBe(true);
  });
  it('is never proven by a token without a sign-in time', () => {
    expect(signedInAfterChange({ signedInVia: 'entra', signedInAt: null }, 'entra', null)).toBe(false);
    expect(signedInAfterChange({ signedInVia: 'entra' }, 'entra', null)).toBe(false);
  });
  it('needs a sign-in after the change', () => {
    expect(signedInAfterChange({ signedInVia: 'entra', signedInAt: secs(T) - 60 }, 'entra', T)).toBe(false);
    expect(signedInAfterChange({ signedInVia: 'entra', signedInAt: secs(T) + 60 }, 'entra', T)).toBe(true);
  });
  it('is not proven without a sign-in time or with an unreadable change time', () => {
    expect(signedInAfterChange({ signedInVia: 'entra', signedInAt: null }, 'entra', T)).toBe(false);
    expect(signedInAfterChange({ signedInVia: 'entra', signedInAt: secs(T) }, 'entra', 'garbage')).toBe(false);
  });
});

describe('acceptedSinceChange', () => {
  it('needs a recorded sign-in that is not older than the last change', () => {
    expect(acceptedSinceChange(null, null)).toBe(false);
    expect(acceptedSinceChange('2026-12-28T09:00:00Z', null)).toBe(true);
    expect(acceptedSinceChange('2026-12-28T09:00:00Z', T)).toBe(false);
    expect(acceptedSinceChange('2026-12-28T11:00:00Z', T)).toBe(true);
    expect(acceptedSinceChange('junk', null)).toBe(false);
    expect(acceptedSinceChange('2026-12-28T11:00:00Z', 'junk')).toBe(false);
  });
});
