// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  applyParentChoice,
  formatCandidateDistance,
  parentStillMissing,
  readParentChoices,
} from './parent-choice';

describe('readParentChoices', () => {
  it('sorts by distance when all have one, keeps given order otherwise, drops repeats', () => {
    const [c] = readParentChoices([
      {
        ruleId: 'r1',
        field: 'park_gid',
        candidates: [
          { key: 'b', label: 'Zeta Park', distanceM: 90 },
          { key: 'a', label: 'Alpha Park', distanceM: 40 },
          { key: 'a', label: 'Alpha again', distanceM: 40 },
          { key: 'c', label: 'Beta Park', distanceM: 40 },
        ],
      },
    ]);
    expect(c!.candidates.map((x) => x.key)).toEqual(['a', 'c', 'b']);
    const [d] = readParentChoices([
      { ruleId: 'r', field: 'f', candidates: [{ key: 'z', label: 'Z' }, { key: 'y', label: 'Y' }] },
    ]);
    expect(d!.candidates.map((x) => x.key)).toEqual(['z', 'y']);
  });

  it('keeps an entry with no candidates (the point is in no parent)', () => {
    expect(readParentChoices([{ ruleId: 'r', field: 'park_gid', candidates: [] }])[0]!.candidates).toEqual([]);
  });

  it('reads the reason and copy', () => {
    const [c] = readParentChoices([
      { ruleId: 'r', field: 'f', reason: 'several', candidates: [{ key: 7, label: 'A', copy: { n: 'A' } }] },
    ]);
    expect(c!.reason).toBe('several');
    expect(c!.candidates[0]).toEqual({ key: 7, copy: { n: 'A' }, label: 'A' });
    expect(applyParentChoice({}, c!, 7)).toEqual({ n: 'A', f: 7 });
  });

  it('ignores malformed input', () => {
    expect(readParentChoices(undefined)).toEqual([]);
    expect(readParentChoices([null, 3, { ruleId: 1, field: 'x' }, { ruleId: 'r', field: '' }])).toEqual([]);
    const [c] = readParentChoices([
      { ruleId: 'r', field: 'f', candidates: [{ key: '' }, { key: 'k', label: '  ', distanceM: -5 }] },
    ]);
    expect(c!.candidates).toEqual([{ key: 'k', copy: {}, label: 'k' }]);
    expect(c!.reason).toBe('none');
  });
});

describe('applyParentChoice', () => {
  it('sets the key without mutating', () => {
    const props = { name: 'Bench' };
    const choice = {
      field: 'park_gid',
      candidates: [{ key: 'abc', label: 'Alpha', copy: { park_name: 'Alpha' } }],
    };
    const next = applyParentChoice(props, choice, 'abc');
    expect(next).toEqual({ name: 'Bench', park_name: 'Alpha', park_gid: 'abc' });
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
