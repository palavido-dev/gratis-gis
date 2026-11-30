// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  EMPTY_FEED_FORM,
  feedHealth,
  formFromFeed,
  formProblem,
  previewBody,
  saveBody,
  type FeedForm,
  type FeedView,
} from './layer-feed';

const feed: FeedView = {
  url: 'https://data.example.test/f.csv',
  format: 'csv',
  authPlacement: 'header',
  authName: 'X-Api-Key',
  hasSecret: true,
  intervalMinutes: 360,
  mode: 'upsert',
  keyField: 'id',
  removeMissing: true,
  maxDropPercent: 30,
  fieldMap: { ID: 'id' },
  options: { latField: 'north', lonField: 'east' },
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
  nextRunAt: '2026-12-01T00:00:00Z',
  running: false,
};

describe('the feed setup form', () => {
  it('round trips a saved feed and never holds its key', () => {
    const form = formFromFeed(feed);
    expect(form.secret).toBe('');
    expect(form.latField).toBe('north');
    const body = saveBody(form);
    expect(body).toMatchObject({
      url: 'https://data.example.test/f.csv',
      format: 'csv',
      mode: 'upsert',
      keyField: 'id',
      removeMissing: true,
      maxDropPercent: 30,
      intervalMinutes: 360,
      authPlacement: 'header',
      authName: 'X-Api-Key',
      fieldMap: { ID: 'id' },
      options: { latField: 'north', lonField: 'east' },
    });
    // No key typed: the request leaves it out, so the stored key stays.
    expect('secret' in body).toBe(false);
  });

  it('sends a key typed in this session, and none when the key settings are removed', () => {
    const typed = saveBody({ ...formFromFeed(feed), secret: 'abc' });
    expect(typed.secret).toBe('abc');
    const removed = saveBody({ ...formFromFeed(feed), authPlacement: '', secret: 'abc' });
    expect(removed.authPlacement).toBeNull();
    expect(removed.authName).toBeNull();
    expect('secret' in removed).toBe(false);
  });

  it('drops key and removal settings that do not apply to a replace feed, and CSV options for other formats', () => {
    const body = saveBody({
      ...EMPTY_FEED_FORM,
      url: 'https://x.test/f.geojson',
      mode: 'replace',
      keyField: 'id',
      removeMissing: true,
      latField: 'lat',
    });
    expect(body.keyField).toBeNull();
    expect(body.removeMissing).toBe(false);
    expect(body.options).toBeNull();
  });

  it('check request carries no field map', () => {
    expect('fieldMap' in previewBody(formFromFeed(feed))).toBe(false);
  });

  it.each<[Partial<FeedForm>, string | null]>([
    [{ url: 'ftp://x' }, 'layerFeed.problemUrl'],
    [{ url: 'https://x.test/f', mode: 'upsert', keyField: '' }, 'layerFeed.problemKey'],
    [{ url: 'https://x.test/f', mode: 'replace', authPlacement: 'query', authName: '' }, 'layerFeed.problemKeyName'],
    [{ url: 'https://x.test/f', mode: 'replace', authPlacement: 'query', authName: 'token', secret: '' }, 'layerFeed.problemKeyValue'],
    [{ url: 'https://x.test/f', mode: 'replace', authPlacement: 'query', authName: 'token', secret: 'k' }, null],
    [{ url: 'https://x.test/f', mode: 'replace' }, null],
  ])('checks %j', (patch, expected) => {
    expect(formProblem({ ...EMPTY_FEED_FORM, ...patch }, false)).toBe(expected);
  });

  it('accepts a missing key value when one is already stored', () => {
    const form = { ...EMPTY_FEED_FORM, url: 'https://x.test/f', mode: 'replace' as const, authPlacement: 'header' as const, authName: 'k' };
    expect(formProblem(form, true)).toBeNull();
  });
});

describe('feed health', () => {
  it('names the state in order of importance', () => {
    expect(feedHealth({ ...feed, running: true })).toBe('running');
    expect(feedHealth({ ...feed, enabled: false })).toBe('paused');
    expect(feedHealth(feed)).toBe('never');
    expect(feedHealth({ ...feed, lastStatus: 'failed' })).toBe('failed');
    expect(feedHealth({ ...feed, lastStatus: 'skipped' })).toBe('skipped');
    expect(feedHealth({ ...feed, lastStatus: 'ok' })).toBe('ok');
  });
});
