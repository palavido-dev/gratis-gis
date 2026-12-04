// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  applyAccuracyRequirement,
  canEditGpsReviewFields,
  gpsReviewFieldNames,
  withoutGpsReviewFields,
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

describe('withoutGpsReviewFields', () => {
  it('drops the flag and the accuracy, keeps the rest', () => {
    expect(
      withoutGpsReviewFields(fields, {
        gps_below_requirement: false,
        gps_accuracy_m: 1,
        note: 'typo fixed',
      }),
    ).toEqual({ note: 'typo fixed' });
  });

  it('drops an accuracy column under another alias', () => {
    expect(
      withoutGpsReviewFields([{ name: 'accuracy' }], { accuracy: 1, a: 2 }),
    ).toEqual({ a: 2 });
  });

  it('passes an absent patch through', () => {
    expect(withoutGpsReviewFields(fields, undefined)).toBeUndefined();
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
