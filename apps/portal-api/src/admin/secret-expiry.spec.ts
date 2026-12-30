// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import {
  assertAcceptableExpiry,
  dueNotice,
  expiryView,
  isCalendarDate,
  SecretExpiryStore,
  todayUtc,
} from './secret-expiry.js';
import { SecretExpiryService } from './secret-expiry.service.js';

describe('expiryView', () => {
  it('counts whole days and picks the state', () => {
    expect(expiryView('2027-03-01', '2027-01-01')).toEqual({ expiresOn: '2027-03-01', daysLeft: 59, state: 'ok' });
    expect(expiryView('2027-01-31', '2027-01-01').state).toBe('soon');
    expect(expiryView('2027-01-31', '2027-01-01').daysLeft).toBe(30);
    expect(expiryView('2027-01-08', '2027-01-01').state).toBe('week');
    expect(expiryView('2027-01-01', '2027-01-01').state).toBe('week');
    expect(expiryView('2027-01-01', '2027-01-01').daysLeft).toBe(0);
  });
  it('works through the end date and is expired the day after', () => {
    expect(expiryView('2027-01-01', '2027-01-02')).toEqual({ expiresOn: '2027-01-01', daysLeft: -1, state: 'expired' });
  });
  it('maps each state to the one notice due', () => {
    expect(dueNotice('ok')).toBeNull();
    expect(dueNotice('soon')).toBe('first');
    expect(dueNotice('week')).toBe('second');
    expect(dueNotice('expired')).toBe('expired');
  });
});

describe('assertAcceptableExpiry', () => {
  const today = '2027-01-10';
  it('accepts today and later dates', () => {
    expect(assertAcceptableExpiry('2027-01-10', today)).toBe('2027-01-10');
    expect(assertAcceptableExpiry('2028-12-31', today)).toBe('2028-12-31');
  });
  it('refuses a non-date, an impossible date, a past date and one too far away', () => {
    for (const bad of ['', 'soon', '2027-13-01', '2027-02-30', '10/01/2027', 5]) {
      expect(() => assertAcceptableExpiry(bad, today)).toThrow(BadRequestException);
    }
    expect(() => assertAcceptableExpiry('2027-01-08', today)).toThrow('already passed');
    expect(() => assertAcceptableExpiry('2040-01-01', today)).toThrow('years away');
  });
  it('knows a calendar date', () => {
    expect(isCalendarDate('2028-02-29')).toBe(true);
    expect(isCalendarDate('2027-02-29')).toBe(false);
    expect(todayUtc(new Date('2027-05-06T23:59:59Z'))).toBe('2027-05-06');
  });
});

function fakePrisma(rows: Array<Record<string, unknown>>) {
  const match = (r: Record<string, unknown>, where: Record<string, unknown>): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'OR') return (v as Array<Record<string, unknown>>).some((c) => match(r, c));
      if (v !== null && typeof v === 'object' && 'not' in (v as object)) {
        const n = (v as { not: Date }).not;
        return r[k] === null ? true : (r[k] as Date).getTime() !== n.getTime();
      }
      if (v instanceof Date) return r[k] instanceof Date && (r[k] as Date).getTime() === v.getTime();
      return r[k] === v;
    });
  return {
    providerSecretExpiry: {
      findMany: jest.fn(async (a?: { where?: Record<string, unknown> }) => rows.filter((r) => match(r, a?.where ?? {}))),
      findFirst: jest.fn(async (a: { where: Record<string, unknown> }) => rows.find((r) => match(r, a.where)) ?? null),
      updateMany: jest.fn(async (a: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hit = rows.filter((r) => match(r, a.where));
        for (const r of hit) Object.assign(r, a.data);
        return { count: hit.length };
      }),
      deleteMany: jest.fn(async (a: { where: Record<string, unknown> }) => {
        const keep = rows.filter((r) => !match(r, a.where));
        const n = rows.length - keep.length;
        rows.splice(0, rows.length, ...keep);
        return { count: n };
      }),
      create: jest.fn(async (a: { data: Record<string, unknown> }) => {
        rows.push({ warned30For: null, warned7For: null, warnedExpiredFor: null, ...a.data });
        return a.data;
      }),
    },
    user: { findMany: jest.fn(async () => [{ id: 'u1' }, { id: 'u2' }]) },
  };
}

const row = (expiresOn: string, extra: Record<string, unknown> = {}) => ({
  orgId: 'o1',
  alias: 'microsoft',
  kind: 'signin',
  expiresOn: new Date(`${expiresOn}T00:00:00Z`),
  warned30For: null,
  warned7For: null,
  warnedExpiredFor: null,
  ...extra,
});

describe('SecretExpiryService', () => {
  const leader = { shouldRun: () => true };
  function build(rows: Array<Record<string, unknown>>) {
    const prisma = fakePrisma(rows);
    const notifications = { notifyMany: jest.fn(async (..._a: unknown[]) => 1) };
    const svc = new SecretExpiryService(prisma as never, leader as never, notifications as never);
    return { prisma, notifications, svc, rows };
  }
  const at = (ymd: string) => new Date(`${ymd}T08:00:00Z`);

  it('sends the 30 day notice once, the 7 day notice once, and the expired notice once', async () => {
    const { svc, notifications } = build([row('2027-02-10')]);
    expect(await svc.check(at('2027-01-05'))).toEqual([]);
    expect(await svc.check(at('2027-01-11'))).toEqual(['o1:microsoft:signin:first']);
    expect(await svc.check(at('2027-01-12'))).toEqual([]);
    expect(await svc.check(at('2027-02-03'))).toEqual(['o1:microsoft:signin:second']);
    expect(await svc.check(at('2027-02-04'))).toEqual([]);
    expect(await svc.check(at('2027-02-11'))).toEqual(['o1:microsoft:signin:expired']);
    expect(await svc.check(at('2027-02-12'))).toEqual([]);
    expect(notifications.notifyMany).toHaveBeenCalledTimes(3);
    const first = (notifications.notifyMany.mock.calls[0] as unknown[])[2] as Record<string, unknown>;
    expect(first).toMatchObject({ kind: 'secret_expiry', alias: 'microsoft', secretKind: 'signin', expiresOn: '2027-02-10', step: 'first' });
  });

  it('sends only the step reached when a date is entered late', async () => {
    const { svc } = build([row('2027-01-14')]);
    expect(await svc.check(at('2027-01-10'))).toEqual(['o1:microsoft:signin:second']);
  });

  it('starts again when the date changes', async () => {
    const rows: Array<Record<string, unknown>> = [row('2027-02-10')];
    const prisma = fakePrisma(rows);
    const notifications = { notifyMany: jest.fn(async (..._a: unknown[]) => 1) };
    const svc = new SecretExpiryService(prisma as never, leader as never, notifications as never);
    expect(await svc.check(at('2027-01-20'))).toHaveLength(1);
    expect(await svc.check(at('2027-01-21'))).toEqual([]);
    await new SecretExpiryStore(prisma as never).set('o1', 'microsoft', 'signin', '2027-02-20');
    expect(await svc.check(at('2027-01-25'))).toEqual(['o1:microsoft:signin:first']);
  });

  it('lets the next pass retry when sending fails, and keeps kinds apart', async () => {
    const { svc, notifications, rows } = build([row('2027-02-10'), row('2027-02-10', { kind: 'check' })]);
    notifications.notifyMany.mockRejectedValueOnce(new Error('mail down'));
    const sent = await svc.check(at('2027-01-20'));
    expect(sent).toEqual(['o1:microsoft:check:first']);
    expect(rows[0]!.warned30For).toBeNull();
    expect(await svc.check(at('2027-01-21'))).toEqual(['o1:microsoft:signin:first']);
  });

  it('does not mark a notice sent when no email was queued, and sends it once email is on', async () => {
    const { svc, notifications, rows } = build([row('2027-02-10')]);
    notifications.notifyMany.mockResolvedValue(0); // email off, or no admin with an address
    expect(await svc.check(at('2027-01-20'))).toEqual([]);
    expect(rows[0]!.warned30For).toBeNull();
    expect(await svc.check(at('2027-01-21'))).toEqual([]);
    notifications.notifyMany.mockResolvedValue(1); // email switched on
    expect(await svc.check(at('2027-01-22'))).toEqual(['o1:microsoft:signin:first']);
    expect(rows[0]!.warned30For).not.toBeNull();
    expect(await svc.check(at('2027-01-23'))).toEqual([]);
  });

  it('does not mark a notice sent when the organization has no admin', async () => {
    const { svc, notifications, prisma } = build([row('2027-02-10')]);
    (prisma.user.findMany as jest.Mock).mockResolvedValueOnce([]);
    expect(await svc.check(at('2027-01-20'))).toEqual([]);
    expect(notifications.notifyMany).not.toHaveBeenCalled();
  });

  it('does nothing when it is not the leader', async () => {
    const prisma = fakePrisma([row('2027-01-14')]);
    const svc = new SecretExpiryService(prisma as never, { shouldRun: () => false } as never, { notifyMany: jest.fn() } as never);
    await svc.handleCron();
    expect(prisma.providerSecretExpiry.findMany).not.toHaveBeenCalled();
  });
});

describe('SecretExpiryStore', () => {
  it('keeps notices when the same date is saved again and clears them for a new one', async () => {
    const rows = [row('2027-02-10', { warned30For: new Date('2027-02-10T00:00:00Z') })];
    const store = new SecretExpiryStore(fakePrisma(rows) as never);
    await store.set('o1', 'microsoft', 'signin', '2027-02-10');
    expect(rows[0]!.warned30For).not.toBeNull();
    await store.set('o1', 'microsoft', 'signin', '2027-03-10');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.warned30For).toBeNull();
    await store.set('o1', 'microsoft', 'signin', null);
    expect(rows).toHaveLength(0);
  });
  it('reports each date with its state, keyed by method and kind', async () => {
    const rows = [row('2027-01-15'), row('2027-01-05', { kind: 'check' })];
    const out = await new SecretExpiryStore(fakePrisma(rows) as never).forOrg('o1', new Date('2027-01-10T00:00:00Z'));
    expect(out['microsoft:signin']).toEqual({ expiresOn: '2027-01-15', daysLeft: 5, state: 'week' });
    expect(out['microsoft:check']?.state).toBe('expired');
  });
});
