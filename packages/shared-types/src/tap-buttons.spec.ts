// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField } from './data-layer';
import type { GpsPosition } from './gps-metadata-stamp';
import {
  buildTapFeature,
  collectionTapButtons,
  isValidTapBoard,
  tapBoardProblems,
  tapIsDefaultView,
  type TapButton,
} from './tap-buttons';

const button = (over: Partial<TapButton> = {}): TapButton => ({
  id: 'b1',
  label: 'Pothole',
  dataLayerId: 'layer-1',
  values: { kind: 'pothole', severity: 2 },
  ...over,
});

const fix = (accuracyM: number): GpsPosition => ({
  lon: -77.9,
  lat: 34.2,
  accuracyM,
  altitudeM: null,
  altitudeAccuracyM: null,
  headingDeg: null,
  speedMps: null,
  fixAt: 1_700_000_000_000,
});

const fields: FeatureField[] = [
  { name: 'kind', type: 'string', label: 'Kind', nullable: true },
  { name: 'severity', type: 'number', label: 'Severity', nullable: true },
  { name: 'gps_accuracy_m', type: 'number', label: 'GPS accuracy', nullable: true },
  { name: 'gps_below_requirement', type: 'boolean', label: 'Below', nullable: true },
];

describe('tap board validation', () => {
  it('accepts an empty board and a normal one', () => {
    expect(isValidTapBoard({ buttons: [] })).toBe(true);
    expect(isValidTapBoard({ buttons: [button(), button({ id: 'b2', label: 'Sign down', color: '#aa3300', size: 'large', confirmOnMap: true })], defaultView: true })).toBe(true);
  });

  it('refuses a repeated label however it is cased, and a repeated id', () => {
    expect(tapBoardProblems({ buttons: [button(), button({ id: 'b2', label: ' pothole ' })] }).join()).toMatch(/repeats the label/);
    expect(tapBoardProblems({ buttons: [button(), button({ label: 'Other' })] }).join()).toMatch(/repeats the id/);
  });

  it('refuses a bad color, size, layer, label and preset', () => {
    const p = tapBoardProblems({
      buttons: [
        button({ color: 'red', size: 'huge' as never, dataLayerId: '', label: '', values: { a: {} as never } }),
      ],
    }).join('|');
    expect(p).toMatch(/color/);
    expect(p).toMatch(/size/);
    expect(p).toMatch(/needs a layer/);
    expect(p).toMatch(/label/);
    expect(p).toMatch(/preset/);
  });

  it('refuses unknown keys and too many buttons', () => {
    expect(isValidTapBoard({ buttons: [], extra: 1 })).toBe(false);
    const many = Array.from({ length: 41 }, (_, i) => button({ id: `i${i}`, label: `L${i}` }));
    expect(isValidTapBoard({ buttons: many })).toBe(false);
  });

  it('reads buttons and the default flag only from a usable board', () => {
    expect(collectionTapButtons(undefined)).toEqual([]);
    expect(collectionTapButtons({ tapButtons: { buttons: [button({ id: '' })] } })).toEqual([]);
    expect(tapIsDefaultView({ tapButtons: { buttons: [], defaultView: true } })).toBe(false);
    expect(tapIsDefaultView({ tapButtons: { buttons: [button()], defaultView: true } })).toBe(true);
  });
});

describe('buildTapFeature', () => {
  it('makes a point at the fix with the presets and the accuracy columns', () => {
    const r = buildTapFeature({ button: button(), fields, fix: fix(3), collectionRequiredM: 5 });
    expect(r.geometry).toEqual({ type: 'Point', coordinates: [-77.9, 34.2] });
    expect(r.properties).toMatchObject({ kind: 'pothole', severity: 2, gps_accuracy_m: 3, gps_below_requirement: false });
    expect(r.verdict.ok).toBe(true);
  });

  it('flags a coarse fix but still builds the record', () => {
    const r = buildTapFeature({ button: button(), fields, fix: fix(12), collectionRequiredM: 5 });
    expect(r.verdict).toEqual({ ok: false, flag: true, reason: 'accuracy' });
    expect(r.properties.gps_below_requirement).toBe(true);
  });

  it('uses the stricter of the collection and device requirement', () => {
    const r = buildTapFeature({ button: button(), fields, fix: fix(4), collectionRequiredM: 5, userRequiredM: 2 });
    expect(r.verdict.flag).toBe(true);
    expect(r.requiredM).toBe(2);
    const loose = buildTapFeature({ button: button(), fields, fix: fix(4), collectionRequiredM: 5, userRequiredM: 50 });
    expect(loose.verdict.flag).toBe(false);
  });

  it('drops a preset for a GPS metadata or server-stamped column', () => {
    const r = buildTapFeature({
      button: button({ values: { kind: 'x', gps_accuracy_m: 0.1, gps_below_requirement: false, speed: 99, submitted_by: 'me' } }),
      fields: [...fields, { name: 'speed', type: 'number', label: 'Speed', nullable: true }, { name: 'submitted_by', type: 'string', label: 'By', nullable: true }],
      fix: fix(12),
      collectionRequiredM: 5,
    });
    expect(r.properties.gps_accuracy_m).toBe(12);
    expect(r.properties.gps_below_requirement).toBe(true);
    expect(r.properties).not.toHaveProperty('submitted_by');
    expect(r.properties.speed).not.toBe(99);
  });

  it('refuses a board that presets such a column', () => {
    expect(tapBoardProblems({ buttons: [button({ values: { gps_accuracy_m: 1 } })] }).join()).toMatch(/cannot preset/);
    expect(tapBoardProblems({ buttons: [button({ values: { submitted_at: 'x' } })] }).join()).toMatch(/cannot preset/);
  });

  it('drops a preset for a field the layer does not have', () => {
    const r = buildTapFeature({ button: button({ values: { kind: 'x', gone: 'y' } }), fields, fix: fix(1) });
    expect(r.properties).not.toHaveProperty('gone');
    expect(r.properties.kind).toBe('x');
  });
});
