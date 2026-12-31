// SPDX-License-Identifier: AGPL-3.0-or-later
import { SamlSignOutService } from './saml-sign-out.service.js';

const T = new Date('2026-12-30T10:00:00Z');

function build(opts: { claim?: boolean; waiting?: boolean; ends?: () => Promise<{ total: number; failed: number }>; linkedFails?: boolean; progressOk?: boolean; beatOk?: boolean; pages?: number } = {}) {
  const pins = {
    waitingSignOuts: jest.fn(async () => (opts.waiting === false ? [] : [{ orgId: 'o', alias: 'campus', requestedAt: T }])),
    claimSignOut: jest.fn(async (..._a: unknown[]) => opts.claim !== false),
    signOutProgress: jest.fn(async () => opts.progressOk !== false),
    signOutBeat: jest.fn(async (..._a: unknown[]) => opts.beatOk !== false),
  };
  const keycloak = {
    linkedUserIds: jest.fn(async (_alias: string, onPage?: () => Promise<void>) => {
      if (opts.linkedFails) throw new Error('down');
      for (let i = 0; i < (opts.pages ?? 1); i++) if (onPage) await onPage();
      return ['kc-1'];
    }),
  };
  const providerCheck = {
    endMethodSessions: jest.fn(async (_o: string, _a: string, _ids: string[], onProgress?: (c: { total: number; done: number; failed: number }) => Promise<boolean>) => {
      if (onProgress) await onProgress({ total: 50, done: 25, failed: 0 });
      return (opts.ends ?? (async () => ({ total: 50, failed: 2 })))();
    }),
  };
  const leader = { shouldRun: jest.fn(() => true) };
  const svc = new SamlSignOutService(pins as never, keycloak as never, providerCheck as never, leader as never);
  return { svc, pins, keycloak, providerCheck, leader };
}

describe('SamlSignOutService', () => {
  afterEach(() => {
    delete process.env.GRATIS_SAML;
  });

  it('takes a waiting request, ends the sessions with the Keycloak-linked people, and records progress then the end', async () => {
    const { svc, pins, providerCheck } = build();
    expect(await svc.runWaiting(T)).toEqual(['o:campus']);
    expect(pins.claimSignOut).toHaveBeenCalledWith('o', 'campus', T, expect.any(String), T);
    expect(providerCheck.endMethodSessions).toHaveBeenCalledWith('o', 'campus', ['kc-1'], expect.any(Function));
    const worker = pins.claimSignOut.mock.calls[0]![3] as string;
    expect(pins.signOutProgress).toHaveBeenNthCalledWith(1, 'o', 'campus', T, worker, expect.any(Date), { total: 50, done: 25, failed: 0 });
    expect(pins.signOutProgress).toHaveBeenLastCalledWith('o', 'campus', T, worker, expect.any(Date), { total: 50, done: 50, failed: 2, finished: true, error: null });
  });

  it('does nothing when another worker has the request or nothing waits', async () => {
    const taken = build({ claim: false });
    expect(await taken.svc.runWaiting(T)).toEqual([]);
    expect(taken.providerCheck.endMethodSessions).not.toHaveBeenCalled();
    expect((await build({ waiting: false }).svc.runWaiting(T))).toEqual([]);
  });

  it('says so, not as a person, when the list of linked people could not be read, and gives an error its own mark', async () => {
    const lookup = build({ linkedFails: true });
    await lookup.svc.runWaiting(T);
    expect(lookup.pins.signOutProgress).toHaveBeenLastCalledWith('o', 'campus', T, expect.any(String), expect.any(Date), { total: 50, done: 50, failed: 2, finished: true, error: 'lookup' });
    const boom = build({ ends: async () => { throw new Error('keycloak down'); } });
    await boom.svc.runWaiting(T);
    expect(boom.pins.signOutProgress).toHaveBeenLastCalledWith('o', 'campus', T, expect.any(String), expect.any(Date), { total: 0, done: 0, failed: 0, finished: true, error: 'stopped' });
  });

  it('hands over quietly, writing nothing more, when replaced', async () => {
    const { svc, pins, providerCheck } = build({ progressOk: false });
    providerCheck.endMethodSessions.mockImplementationOnce(async (_o, _a, _i, onProgress) => {
      const keep = await onProgress?.({ total: 50, done: 25, failed: 0 });
      expect(keep).toBe(false);
      throw new Error('replaced');
    });
    await svc.runWaiting(T);
    // Only the checkpoint write that told it to stop; no failure or finish was written after it.
    expect(pins.signOutProgress).toHaveBeenCalledTimes(1);
  });

  it('shows a sign of life after each page of the linked people, and hands over when it was replaced meanwhile', async () => {
    const live = build({ pages: 3 });
    await live.svc.runWaiting(T);
    expect(live.pins.signOutBeat).toHaveBeenCalledTimes(3);
    const worker = live.pins.claimSignOut.mock.calls[0]![3];
    expect(live.pins.signOutBeat).toHaveBeenCalledWith('o', 'campus', T, worker, expect.any(Date));
    const replaced = build({ pages: 3, beatOk: false });
    await replaced.svc.runWaiting(T);
    expect(replaced.pins.signOutBeat).toHaveBeenCalledTimes(1);
    expect(replaced.providerCheck.endMethodSessions).not.toHaveBeenCalled();
    expect(replaced.pins.signOutProgress).not.toHaveBeenCalled();
  });

  it('runs on the minute only on the leader and only where SAML is on', async () => {
    const { svc, pins, leader } = build();
    await svc.handleCron();
    expect(pins.waitingSignOuts).not.toHaveBeenCalled();
    process.env.GRATIS_SAML = 'on';
    leader.shouldRun.mockReturnValueOnce(false);
    await svc.handleCron();
    expect(pins.waitingSignOuts).not.toHaveBeenCalled();
    await svc.handleCron();
    expect(pins.waitingSignOuts).toHaveBeenCalledTimes(1);
  });
});
