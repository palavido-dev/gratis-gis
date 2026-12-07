// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  mergeLogs,
  addToLog,
  groupByDay,
  parseLog,
  pruneLog,
  SUBMISSION_LOG_DAYS,
  SUBMISSION_LOG_MAX,
  type SubmissionLogEntry,
} from './submission-log';

const DAY = 24 * 60 * 60 * 1000;
const NOON = new Date(2026, 11, 7, 12, 0, 0).getTime();
const entry = (id: string, at: number): SubmissionLogEntry => ({
  featureId: id,
  dataLayerId: 'd',
  layerKey: 'responses',
  at,
});

describe('submission log', () => {
  it('drops entries older than the window and sorts newest first', () => {
    const kept = pruneLog(
      [entry('old', NOON - (SUBMISSION_LOG_DAYS + 1) * DAY), entry('a', NOON - DAY), entry('b', NOON)],
      NOON,
    );
    expect(kept.map((e) => e.featureId)).toEqual(['b', 'a']);
  });

  it('keeps at most the cap', () => {
    const many = Array.from({ length: SUBMISSION_LOG_MAX + 20 }, (_, i) => entry(`f${i}`, NOON - i * 1000));
    expect(pruneLog(many, NOON)).toHaveLength(SUBMISSION_LOG_MAX);
  });

  it('replaces a feature already in the log instead of listing it twice', () => {
    const next = addToLog([entry('a', NOON - 5000)], entry('a', NOON), NOON);
    expect(next).toHaveLength(1);
    expect(next[0]!.at).toBe(NOON);
  });

  it('groups by local day: today, yesterday, then dates', () => {
    const days = groupByDay(
      [entry('t1', NOON - 3600_000), entry('t2', NOON), entry('y', NOON - DAY), entry('older', NOON - 5 * DAY)],
      NOON,
    );
    expect(days.map((d) => d.kind)).toEqual(['today', 'yesterday', 'date']);
    expect(days[0]!.entries.map((e) => e.featureId)).toEqual(['t2', 't1']);
  });

  it('reads a damaged log as empty and skips bad rows', () => {
    expect(parseLog('not json')).toEqual([]);
    expect(parseLog(null)).toEqual([]);
    expect(parseLog(JSON.stringify([entry('ok', 1), { featureId: 3 }]))).toHaveLength(1);
  });
});

describe('mergeLogs', () => {
  it('keeps the newer entry per feature and entries from both', () => {
    const e = (featureId: string, at: number) => ({ featureId, dataLayerId: 'd', layerKey: 'k', at });
    const now = 1_000_000_000_000;
    const out = mergeLogs([e('a', now - 5), e('b', now - 9)], [e('a', now - 1), e('c', now - 3)], now);
    expect(out.map((x) => [x.featureId, x.at])).toEqual([['a', now - 1], ['c', now - 3], ['b', now - 9]]);
  });
});
