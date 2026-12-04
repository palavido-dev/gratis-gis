// SPDX-License-Identifier: AGPL-3.0-or-later
import { applyAccuracyRequirement } from './gps-accuracy-flag.js';

const fields = [
  { name: 'gps_accuracy_m' },
  { name: 'gps_below_requirement' },
  { name: 'note' },
];

describe('applyAccuracyRequirement', () => {
  it('flags a feature whose stored accuracy is worse than the requirement', () => {
    const out = applyAccuracyRequirement(
      fields,
      [{ properties: { gps_accuracy_m: 12 } }],
      5,
    );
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
