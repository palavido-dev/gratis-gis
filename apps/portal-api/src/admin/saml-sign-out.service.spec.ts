// SPDX-License-Identifier: AGPL-3.0-or-later
import { SamlSignOutService } from './saml-sign-out.service.js';

const T = new Date('2026-12-30T10:00:00Z');

function build(opts: { claim?: boolean; waiting?: boolean; ends?: () => Promise<{ total: number; failed: number }>; linkedFails?: boolean; progressOk?: boolean } = {}) {
  const pins = {
    waitingSignOuts: jest.fn(async () => (opts.waiting === false ? [] : [{ orgId: 'o', alias: 'campus', requestedAt: T }])),
    claimSignOut: jest.fn(async () => opts.claim !== false),
    signOutProgress: jest.fn(async () => opts.progressOk !== false),
  };
  const keycloak = {
    linkedUserIds: jest.fn(async () => {
      if (opts.linkedFails) throw new Error('down');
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
    expect(pins.claimSignOut).toHaveBeenCalledWith('o', 'campus', T, T);
    expect(providerCheck.endMethodSessions).toHaveBeenCalledWith('o', 'campus', ['kc-1'], expect.any(Function));
    expect(pins.signOutProgress).toHaveBeenNthCalledWith(1, 'o', 'campus', T, expect.any(Date), { total: 50, done: 25, failed: 0 });
    expect(pins.signOutProgress).toHaveBeenLastCalledWith('o', 'campus', T, expect.any(Date), { total: 50, done: 50, failed: 2, finished: true });
  });

  it('does nothing when another worker has the request or nothing waits', async () => {
    const taken = build({ claim: false });
    expect(await taken.svc.runWaiting(T)).toEqual([]);
    expect(taken.providerCheck.endMethodSessions).not.toHaveBeenCalled();
    expect((await build({ waiting: false }).svc.runWaiting(T))).toEqual([]);
  });

  it('counts a failed Keycloak lookup as a failure, and an error as a finished run with one failure', async () => {
    const lookup = build({ linkedFails: true });
    await lookup.svc.runWaiting(T);
    expect(lookup.pins.signOutProgress).toHaveBeenLastCalledWith('o', 'campus', T, expect.any(Date), { total: 51, done: 51, failed: 3, finished: true });
    const boom = build({ ends: async () => { throw new Error('keycloak down'); } });
    await boom.svc.runWaiting(T);
    expect(boom.pins.signOutProgress).toHaveBeenLastCalledWith('o', 'campus', T, expect.any(Date), { total: 0, done: 0, failed: 1, finished: true });
  });

  it('stops when a newer request replaced this one', async () => {
    const { svc, providerCheck } = build({ progressOk: false });
    providerCheck.endMethodSessions.mockImplementationOnce(async (_o, _a, _i, onProgress) => {
      const keep = await onProgress?.({ total: 50, done: 25, failed: 0 });
      expect(keep).toBe(false);
      throw new Error('replaced');
    });
    await svc.runWaiting(T);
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
