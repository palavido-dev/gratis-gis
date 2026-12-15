// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest';
import { pickSublayer } from './target-sublayer';

const table = { id: 'submissions', geometryType: null };
const trees = { id: 'trees', geometryType: 'point' };

describe('pickSublayer', () => {
  it('uses the layer key when there is one', () => {
    expect(pickSublayer([trees, table], 'submissions', true)).toBe(table);
  });
  it('takes the first shaped sublayer without a key', () => {
    expect(pickSublayer([table, trees], undefined, true)).toBe(trees);
  });
  it('takes the first table for a target with no shaped sublayer', () => {
    expect(pickSublayer([table], undefined, true)).toBe(table);
  });
  it('gives a map layer nothing when there is no shaped sublayer', () => {
    expect(pickSublayer([table], undefined, false)).toBeUndefined();
  });
});
