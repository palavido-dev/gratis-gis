// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  applyParentChoice,
  formatCandidateDistance,
  parentStillMissing,
  readParentChoices,
} from './parent-choice';

describe('readParentChoices', () => {
  it('orders nearest first, then by name, and drops repeats', () => {
    const [c] = readParentChoices([
      {
        ruleId: 'r1',
        field: 'park_gid',
        candidates: [
          { key: 'b', label: 'Zeta Park' },
          { key: 'a', label: 'Alpha Park', distanceM: 40 },
          { key: 'a', label: 'Alpha again', distanceM: 40 },
          { key: 'c', label: 'Beta Park' },
        ],
      },
    ]);
    expect(c!.candidates.map((x) => x.key)).toEqual(['a', 'c', 'b']);
  });

  it('keeps an entry with no candidates (the point is in no parent)', () => {
    expect(readParentChoices([{ ruleId: 'r', field: 'park_gid', candidates: [] }])[0]!.candidates).toEqual([]);
  });

  it('ignores malformed input', () => {
    expect(readParentChoices(undefined)).toEqual([]);
    expect(readParentChoices([null, 3, { ruleId: 1, field: 'x' }, { ruleId: 'r', field: '' }])).toEqual([]);
    const [c] = readParentChoices([
      { ruleId: 'r', field: 'f', candidates: [{ key: '' }, { key: 'k', label: '  ', distanceM: -5 }] },
    ]);
    expect(c!.candidates).toEqual([{ key: 'k', label: 'k' }]);
  });
});

describe('applyParentChoice', () => {
  it('sets the key without mutating', () => {
    const props = { name: 'Bench' };
    const next = applyParentChoice(props, { field: 'park_gid' }, 'abc');
    expect(next).toEqual({ name: 'Bench', park_gid: 'abc' });
    expect(props).toEqual({ name: 'Bench' });
  });
});

describe('parentStillMissing', () => {
  it('treats blank and absent as missing', () => {
    expect(parentStillMissing({}, { field: 'k' })).toBe(true);
    expect(parentStillMissing({ k: ' ' }, { field: 'k' })).toBe(true);
    expect(parentStillMissing({ k: 'x' }, { field: 'k' })).toBe(false);
  });
});

describe('formatCandidateDistance', () => {
  it('uses metres then kilometres', () => {
    expect(formatCandidateDistance(119.6)).toBe('120 m');
    expect(formatCandidateDistance(1400)).toBe('1.4 km');
  });
});
