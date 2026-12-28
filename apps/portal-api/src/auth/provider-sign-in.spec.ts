// SPDX-License-Identifier: AGPL-3.0-or-later
import { ProviderSignInService, realSignInTime } from './provider-sign-in.js';

function build(initial: unknown = null) {
  let stored: unknown = initial;
  const updates: unknown[] = [];
  const prisma = {
    organization: {
      findFirst: jest.fn(async () => ({ providerSignIns: stored })),
      update: jest.fn(async ({ data }: { data: { providerSignIns: unknown } }) => {
        stored = data.providerSignIns;
        updates.push(stored);
      }),
    },
  };
  return { svc: new ProviderSignInService(prisma as never), get: () => stored, updates };
}

const secs = (iso: string) => Math.floor(Date.parse(iso) / 1000);

describe('realSignInTime', () => {
  it('is the token\'s auth_time and nothing else', () => {
    expect(realSignInTime({ auth_time: 5 })).toBe(5);
    expect(realSignInTime({})).toBeNull();
    expect(realSignInTime({ auth_time: '5' })).toBeNull();
    expect(realSignInTime({ auth_time: Number.NaN })).toBeNull();
  });
});

describe('ProviderSignInService', () => {
  it('records the first accepted sign-in of a method that never changed', async () => {
    const { svc, get } = build();
    await svc.noteAccepted('o', 'entra', secs('2026-12-28T09:00:00Z'));
    expect(get()).toEqual({ entra: { acceptedAt: '2026-12-28T09:00:00.000Z' } });
  });

  it('does not count a session from before a change, even though it keeps being refreshed', async () => {
    const { svc, get } = build();
    await svc.markChanged('o', 'entra', new Date('2026-12-28T10:00:00Z'));
    // auth_time is the old sign-in; a refresh does not move it, so it stays before the change.
    await svc.noteAccepted('o', 'entra', secs('2026-12-28T09:00:00Z'));
    expect((get() as Record<string, { acceptedAt?: string }>).entra!.acceptedAt).toBeUndefined();
    await svc.noteAccepted('o', 'entra', secs('2026-12-28T10:05:00Z'));
    expect((get() as Record<string, { acceptedAt?: string }>).entra!.acceptedAt).toBe('2026-12-28T10:05:00.000Z');
  });

  it('writes nothing for a password sign-in or a token without a sign-in time, and forgets a removed method', async () => {
    const { svc, updates, get } = build({ entra: { acceptedAt: '2026-12-28T09:00:00.000Z' } });
    await svc.noteAccepted('o', null, 5);
    await svc.noteAccepted('o', 'entra', null);
    expect(updates).toHaveLength(0);
    await svc.forget('o', 'entra');
    expect(get()).toEqual({});
  });

  it('keeps the other methods\' records when one changes', async () => {
    const { svc, get } = build({ a: { acceptedAt: '2026-12-28T09:00:00.000Z' } });
    await svc.markChanged('o', 'b', new Date('2026-12-28T10:00:00Z'));
    expect(get()).toEqual({ a: { acceptedAt: '2026-12-28T09:00:00.000Z' }, b: { changedAt: '2026-12-28T10:00:00.000Z' } });
  });
});
