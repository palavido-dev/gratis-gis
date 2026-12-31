// SPDX-License-Identifier: AGPL-3.0-or-later
import { SamlPinStore, SIGN_OUT_QUIET_MS, SIGN_OUT_STALE_MS } from './saml-pin.js';

const T = new Date('2026-12-30T10:00:00Z');
const row = (over: Record<string, unknown> = {}) => ({
  orgId: 'o', alias: 'campus', signedOutAt: T, signOutStartedAt: null, signOutFinishedAt: null, signOutTotal: null, signOutDone: null, signOutFailed: null, signOutWorker: null, signOutError: null, ...over,
});

function build(rows: Array<ReturnType<typeof row>>) {
  const prisma = {
    providerSamlSignOut: {
      findFirst: jest.fn(async () => rows[0] ?? null),
      findMany: jest.fn(async () => rows),
      upsert: jest.fn(async () => undefined),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
  };
  return { store: new SamlPinStore(prisma as never), prisma };
}

describe('SamlPinStore sign-out state', () => {
  const at = (ms: number) => new Date(T.getTime() + ms);

  it('is waiting until taken, running while its worker is heard from, paused when it goes quiet, waiting again when given up on, done once finished', async () => {
    expect((await build([row()]).store.signOutState('o', 'campus', at(1000)))?.state).toBe('waiting');
    expect((await build([row({ signOutStartedAt: at(500) })]).store.signOutState('o', 'campus', at(1000)))?.state).toBe('running');
    expect((await build([row({ signOutStartedAt: at(500) })]).store.signOutState('o', 'campus', at(500 + SIGN_OUT_QUIET_MS + 1)))?.state).toBe('stalled');
    expect((await build([row({ signOutStartedAt: at(500) })]).store.signOutState('o', 'campus', at(500 + SIGN_OUT_STALE_MS + 1)))?.state).toBe('waiting');
    expect((await build([row({ signOutStartedAt: at(500), signOutFinishedAt: at(900) })]).store.signOutState('o', 'campus', at(1000)))?.state).toBe('done');
    // A finish older than a newer request does not count.
    expect((await build([row({ signedOutAt: at(2000), signOutFinishedAt: at(900) })]).store.signOutState('o', 'campus', at(3000)))?.state).toBe('waiting');
    expect(await build([]).store.signOutState('o', 'campus', at(1000))).toBeNull();
  });

  it('reads why a run ended badly, apart from the people counted', async () => {
    expect((await build([row({ signOutError: 'stopped' })]).store.signOutState('o', 'campus', at(1000)))?.error).toBe('stopped');
    expect((await build([row({ signOutError: 'lookup' })]).store.signOutState('o', 'campus', at(1000)))?.error).toBe('lookup');
    expect((await build([row({ signOutError: 'junk' })]).store.signOutState('o', 'campus', at(1000)))?.error).toBeNull();
  });

  it('lists only the requests nobody is working on', async () => {
    const { store } = build([row(), row({ alias: 'busy', signOutStartedAt: at(900) }), row({ alias: 'ended', signOutFinishedAt: at(900) })]);
    expect(await store.waitingSignOuts(at(1000))).toEqual([{ orgId: 'o', alias: 'campus', requestedAt: T }]);
  });

  it('starts the count over on a new request, in its own table and never in a trust record', async () => {
    const { store, prisma } = build([]);
    await store.markSignedOut('o', 'campus', at(5000));
    expect(prisma.providerSamlSignOut.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ signedOutAt: at(5000), signOutStartedAt: null, signOutFinishedAt: null, signOutDone: null, signOutWorker: null, signOutError: null }) }),
    );
  });

  it('records progress only for the worker that holds the request, so a replaced worker is told to stop', async () => {
    const { store, prisma } = build([]);
    prisma.providerSamlSignOut.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await store.signOutProgress('o', 'campus', T, 'w1', at(1), { total: 5, done: 1, failed: 0 })).toBe(false);
    expect(prisma.providerSamlSignOut.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { orgId: 'o', alias: 'campus', signedOutAt: T, signOutWorker: 'w1' } }));
  });

  it('writes only a sign of life for the worker that holds the request', async () => {
    const { store, prisma } = build([]);
    expect(await store.signOutBeat('o', 'campus', T, 'w1', at(5))).toBe(true);
    expect(prisma.providerSamlSignOut.updateMany).toHaveBeenCalledWith({
      where: { orgId: 'o', alias: 'campus', signedOutAt: T, signOutWorker: 'w1' },
      data: { signOutStartedAt: at(5) },
    });
    prisma.providerSamlSignOut.updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await store.signOutBeat('o', 'campus', T, 'w2', at(6))).toBe(false);
  });

  it('takes the request for a worker id', async () => {
    const { store, prisma } = build([]);
    expect(await store.claimSignOut('o', 'campus', T, 'w1', at(1))).toBe(true);
    expect(prisma.providerSamlSignOut.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ signOutWorker: 'w1' }) }));
  });
});
