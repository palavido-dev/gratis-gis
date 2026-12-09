// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  applyAccuracyRequirement,
  canEditGpsReviewFields,
  gpsReviewFieldNames,
  dropGpsReviewFieldsOnPeerRow,
} from './gps-accuracy-flag.js';

const fields = [{ name: 'gps_accuracy_m' }, { name: 'gps_below_requirement' }, { name: 'note' }];

describe('applyAccuracyRequirement', () => {
  it('flags a feature whose stored accuracy is worse than the requirement', () => {
    const out = applyAccuracyRequirement(fields, [{ properties: { gps_accuracy_m: 12 } }], 5);
    expect(out[0]!.properties).toEqual({
      gps_accuracy_m: 12,
      gps_below_requirement: true,
    });
  });

  it('leaves a good fix alone', () => {
    const f = [{ properties: { gps_accuracy_m: 3 } }];
    expect(applyAccuracyRequirement(fields, f, 5)).toEqual(f);
  });

  it('never clears a flag the client set', () => {
    const f = [{ properties: { gps_accuracy_m: 3, gps_below_requirement: true } }];
    expect(applyAccuracyRequirement(fields, f, 5)[0]!.properties).toMatchObject({
      gps_below_requirement: true,
    });
  });

  it('does nothing without a requirement, a flag column or an accuracy', () => {
    const f = [{ properties: { gps_accuracy_m: 90 } }];
    expect(applyAccuracyRequirement(fields, f, null)).toEqual(f);
    expect(applyAccuracyRequirement([{ name: 'gps_accuracy_m' }], f, 5)).toEqual(f);
    const none = [{ properties: { note: 'x' } }];
    expect(applyAccuracyRequirement(fields, none, 5)).toEqual(none);
    const noProps = [{}];
    expect(applyAccuracyRequirement(fields, noProps, 5)).toEqual(noProps);
  });

  it('finds the accuracy under another alias', () => {
    const out = applyAccuracyRequirement(
      [{ name: 'accuracy' }, { name: 'gps_below_requirement' }],
      [{ properties: { accuracy: 20 } }],
      5,
    );
    expect(out[0]!.properties).toMatchObject({ gps_below_requirement: true });
  });
});

describe('dropGpsReviewFieldsOnPeerRow', () => {
  const names = new Set(['gps_below_requirement', 'gps_accuracy_m']);

  it('drops the flag and the accuracy from a peer row, keeps the rest', () => {
    expect(
      dropGpsReviewFieldsOnPeerRow(names, { gps_below_requirement: false, GPS_ACCURACY_M: 1, note: 'x' }, 'other', 'me'),
    ).toEqual({ note: 'x' });
  });

  it('leaves the patch alone on a row the caller created', () => {
    const p = { gps_below_requirement: false };
    expect(dropGpsReviewFieldsOnPeerRow(names, p, 'me', 'me')).toBe(p);
  });

  it('leaves the patch alone when nothing is locked (owner or admin)', () => {
    const p = { gps_below_requirement: false };
    expect(dropGpsReviewFieldsOnPeerRow(undefined, p, 'other', 'me')).toBe(p);
  });
});

describe('column preference', () => {
  it('reads gps_accuracy_m before a look-alike column', () => {
    const out = applyAccuracyRequirement(
      [{ name: 'accuracy' }, { name: 'gps_accuracy_m' }, { name: 'gps_below_requirement' }],
      [{ properties: { accuracy: 1, gps_accuracy_m: 20 } }],
      5,
    );
    expect(out[0]!.properties).toMatchObject({ gps_below_requirement: true });
  });
});

describe('who may change the GPS review fields', () => {
  const item = { ownerId: 'owner' };

  it('allows the layer owner and org admins only', () => {
    expect(canEditGpsReviewFields({ id: 'owner', orgRole: 'member' }, item)).toBe(true);
    expect(canEditGpsReviewFields({ id: 'a', orgRole: 'admin' }, item)).toBe(true);
  });

  it('refuses a collector or an editor with an all-rows share', () => {
    expect(canEditGpsReviewFields({ id: 'c', orgRole: 'member' }, item)).toBe(false);
    expect(canEditGpsReviewFields({ id: 'c', orgRole: 'editor' }, item)).toBe(false);
  });

  it('names the flag and every accuracy column', () => {
    expect(
      [...gpsReviewFieldNames([{ name: 'accuracy' }, { name: 'note' }, { name: 'gps_accuracy_m' }])].sort(),
    ).toEqual(['accuracy', 'gps_accuracy_m', 'gps_below_requirement']);
  });
});
