// SPDX-License-Identifier: AGPL-3.0-or-later
import { DEFAULT_LAYER_LABELS, withFieldLabelFloor } from './map';

describe('withFieldLabelFloor', () => {
  it('raises a small size and thin halo', () => {
    const out = withFieldLabelFloor({ ...DEFAULT_LAYER_LABELS, size: 10, haloWidth: 1 });
    expect(out.size).toBe(15);
    expect(out.haloWidth).toBe(2);
  });
  it('keeps a larger saved size and the default', () => {
    expect(withFieldLabelFloor({ ...DEFAULT_LAYER_LABELS, size: 20, haloWidth: 3 }).size).toBe(20);
    expect(withFieldLabelFloor(DEFAULT_LAYER_LABELS)).toBe(DEFAULT_LAYER_LABELS);
  });
});
