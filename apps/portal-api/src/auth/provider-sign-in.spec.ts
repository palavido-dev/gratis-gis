// SPDX-License-Identifier: AGPL-3.0-or-later
import { ProviderSignInService, realSignInTime } from './provider-sign-in.js';

function build(opts: { written?: number; stored?: unknown; fail?: boolean } = {}) {
  const prisma = {
    organization: { findFirst: jest.fn(async () => ({ providerSignIns: opts.stored ?? null })) },
    $executeRaw: jest.fn(async () => {
      if (opts.fail) throw new Error('database down');
      return opts.written ?? 1;
    }),
  };
  return { svc: new ProviderSignInService(prisma as never), prisma };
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

// What each write does to the stored record (one statement per write, so a
// racing edit and sign-in cannot lose each other's change) is run against a
// real database in src/testing/isolation/provider-sign-in.pg.spec.ts.
describe('ProviderSignInService', () => {
  it('writes nothing for a password sign-in or a token without a sign-in time', async () => {
    const { svc, prisma } = build();
    await svc.noteAccepted('o', null, 5);
    await svc.noteAccepted('o', 'entra', null);
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('writes once, then leaves the database alone for a minute', async () => {
    const { svc, prisma } = build();
    await svc.noteAccepted('o', 'entra', secs('2026-12-28T10:05:00Z'));
    await svc.noteAccepted('o', 'entra', secs('2026-12-28T10:06:00Z'));
    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('keeps trying when the sign-in was too old to count, and never throws', async () => {
    const stale = build({ written: 0, stored: { entra: { changedAt: '2026-12-28T10:00:00.000Z' } } });
    await stale.svc.noteAccepted('o', 'entra', secs('2026-12-28T09:00:00Z'));
    await stale.svc.noteAccepted('o', 'entra', secs('2026-12-28T09:00:00Z'));
    expect(stale.prisma.$executeRaw).toHaveBeenCalledTimes(2);
    const down = build({ fail: true });
    await expect(down.svc.noteAccepted('o', 'entra', secs('2026-12-28T10:05:00Z'))).resolves.toBeUndefined();
  });

  it('reads the record back as plain times and ignores anything else in the column', async () => {
    const { svc } = build({ stored: { a: { changedAt: '2026-12-28T10:00:00.000Z', junk: 1 }, b: 'x' } });
    expect(await svc.records('o')).toEqual({ a: { changedAt: '2026-12-28T10:00:00.000Z' } });
  });
});
