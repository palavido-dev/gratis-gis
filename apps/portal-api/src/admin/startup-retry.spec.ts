// SPDX-License-Identifier: AGPL-3.0-or-later
import { isAdminAuthError, retryStartupTask, startStartupTask } from './startup-retry.js';

const log = () => ({ log: jest.fn(), warn: jest.fn() });

describe('retryStartupTask', () => {
  it('does not retry or log when the first attempt finishes', async () => {
    const l = log();
    const attempt = jest.fn().mockResolvedValue(true);
    await expect(retryStartupTask({ label: 'x', attempt, log: l })).resolves.toBe(true);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(l.warn).not.toHaveBeenCalled();
  });

  it('retries with the delays, logs once, and recovers', async () => {
    const l = log();
    const sleeps: number[] = [];
    const attempt = jest
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const beforeRetry = jest.fn();
    const ok = await retryStartupTask({
      label: 'x',
      attempt,
      log: l,
      delaysMs: [1, 2, 3],
      sleep: async (ms) => void sleeps.push(ms),
      beforeRetry,
    });
    expect(ok).toBe(true);
    expect(sleeps).toEqual([1, 2]);
    expect(beforeRetry).toHaveBeenCalledTimes(2);
    expect(attempt.mock.calls.map((c) => c[0])).toEqual([false, true, true]);
    expect(l.warn).toHaveBeenCalledTimes(1);
    expect(l.log).toHaveBeenCalledTimes(1);
  });

  it('gives up after the last delay with one more line', async () => {
    const l = log();
    const attempt = jest.fn().mockResolvedValue(false);
    const ok = await retryStartupTask({
      label: 'x',
      attempt,
      log: l,
      delaysMs: [1, 1],
      sleep: async () => undefined,
    });
    expect(ok).toBe(false);
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(l.warn).toHaveBeenCalledTimes(2);
  });
});

describe('startStartupTask', () => {
  it('resolves after the first attempt while retries carry on', async () => {
    const l = log();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const attempt = jest
      .fn()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(async () => {
        await gate;
        return true;
      });
    await startStartupTask({ label: 'x', attempt, log: l, delaysMs: [1], sleep: async () => undefined });
    expect(attempt).toHaveBeenCalledTimes(2);
    release();
  });

  it('resolves and warns when the first attempt throws', async () => {
    const l = log();
    const attempt = jest.fn().mockRejectedValue(new Error('boom'));
    await startStartupTask({ label: 'x', attempt, log: l, delaysMs: [] });
    expect(l.warn).toHaveBeenCalled();
  });
});

describe('isAdminAuthError', () => {
  it('recognises 401 and 403 by status or message', () => {
    expect(isAdminAuthError(Object.assign(new Error('x'), { status: 401 }))).toBe(true);
    expect(isAdminAuthError(new Error('Lookup of admin client failed: 403'))).toBe(true);
    expect(isAdminAuthError(new Error('Keycloak token fetch failed (401).'))).toBe(true);
  });
  it('ignores other failures', () => {
    expect(isAdminAuthError(new Error('connect ECONNREFUSED'))).toBe(false);
    expect(isAdminAuthError(new Error('lookup failed: 500'))).toBe(false);
  });
});
