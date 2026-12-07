// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { FeedRefreshService, nextRunDelayMs, toView, type FeedInput } from './feed-refresh.service.js';

const FIELDS = ['id', 'name', 'level'];
const base: FeedInput = {
  url: 'https://data.example.test/feed.geojson',
  format: 'geojson',
  intervalMinutes: 60,
  mode: 'upsert',
  keyField: 'id',
};
const service = new FeedRefreshService({} as never);

describe('validating a feed setup', () => {
  it('accepts a sound setup', () => {
    expect(() => service.validate(base, FIELDS)).not.toThrow();
  });

  it.each([
    ['an address with a login', { url: 'https://user:pw@data.example.test/f' }, /key field/],
    ['a file address', { url: 'file:///etc/passwd' }, /http/],
    ['not an address', { url: 'banana' }, /web address/],
    ['an interval under five minutes', { intervalMinutes: 1 }, /between 5 minutes/],
    ['a limit over 100', { maxDropPercent: 101 }, /0 to 100/],
    ['a key field the layer lacks', { keyField: 'nope' }, /no field "nope"/],
    ['key mode with no key field', { keyField: null }, /identifies a feature/],
    ['a header that could change the request', { authPlacement: 'header' as const, authName: 'Host' }, /not valid/],
    ['a header name with a space', { authPlacement: 'header' as const, authName: 'X Key' }, /not valid/],
    ['two columns into one field', { fieldMap: { a: 'name', b: 'name' } }, /Two columns/],
    ['a target the layer lacks', { fieldMap: { a: 'ghost' } }, /no field "ghost"/],
  ])('refuses %s', (_label, patch, message) => {
    expect(() => service.validate({ ...base, ...patch } as FeedInput, FIELDS)).toThrow(BadRequestException);
    expect(() => service.validate({ ...base, ...patch } as FeedInput, FIELDS)).toThrow(message);
  });

  it('does not ask a replace feed for a key', () => {
    expect(() => service.validate({ ...base, mode: 'replace', keyField: null }, FIELDS)).not.toThrow();
  });
});

describe('the wait after a run', () => {
  it('keeps the schedule for the first two failures, then backs off to a day', () => {
    const hour = 60 * 60_000;
    expect(nextRunDelayMs(60, 0)).toBe(hour);
    expect(nextRunDelayMs(60, 2)).toBe(hour);
    expect(nextRunDelayMs(60, 3)).toBe(2 * hour);
    expect(nextRunDelayMs(60, 4)).toBe(4 * hour);
    expect(nextRunDelayMs(60, 40)).toBe(24 * hour);
  });

  it('never waits less than the interval, even when it is longer than a day', () => {
    const week = 7 * 24 * 60 * 60_000;
    expect(nextRunDelayMs(7 * 24 * 60, 6)).toBe(week);
  });
});

describe('the view of a feed', () => {
  const row = {
    id: 'f1',
    url: 'https://data.example.test/f',
    format: 'csv',
    authPlacement: 'header',
    authName: 'X-Api-Key',
    encryptedSecret: 'v2.abc.SECRETCIPHERTEXT',
    secretIv: 'IVIVIV',
    intervalMinutes: 60,
    mode: 'upsert',
    keyField: 'id',
    removeMissing: false,
    maxDropPercent: 50,
    fieldMap: null,
    options: null,
    enabled: true,
    lastRunAt: null,
    lastStatus: null,
    lastAdded: 0,
    lastUpdated: 0,
    lastRemoved: 0,
    lastUnchanged: 0,
    lastError: null,
    lastNote: null,
    failureCount: 0,
    nextRunAt: new Date('2026-12-01T00:00:00Z'),
    runningSince: null,
  } as never;

  it('says a key is set and never carries it', () => {
    const view = toView(row);
    expect(view.hasSecret).toBe(true);
    const text = JSON.stringify(view);
    expect(text).not.toContain('SECRETCIPHERTEXT');
    expect(text).not.toContain('IVIVIV');
    expect(Object.keys(view)).not.toContain('encryptedSecret');
  });
});

describe('sameOrigin', () => {
  it('compares scheme, host and port', () => {
    const { sameOrigin } = jest.requireActual('./feed-refresh.service.js');
    expect(sameOrigin('https://a.test/x', 'https://a.test/y?z=1')).toBe(true);
    expect(sameOrigin('https://a.test/x', 'http://a.test/x')).toBe(false);
    expect(sameOrigin('https://a.test/x', 'https://b.test/x')).toBe(false);
    expect(sameOrigin('https://a.test/x', 'https://a.test:8443/x')).toBe(false);
    expect(sameOrigin('https://a.test/x', 'not a url')).toBe(false);
  });
});
