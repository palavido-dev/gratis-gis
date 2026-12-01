// SPDX-License-Identifier: AGPL-3.0-or-later
/// <reference types="jest" />
import type { FeatureField } from './data-layer';
import { classifyGpsField, stampGpsMetadata } from './gps-metadata-stamp';

const field = (name: string, type: FeatureField['type'] = 'number'): FeatureField => ({
  name,
  label: name,
  type,
  nullable: true,
});

const fix = {
  lon: -117,
  lat: 34,
  accuracyM: 4,
  altitudeM: 120,
  altitudeAccuracyM: null,
  headingDeg: null,
  speedMps: null,
  fixAt: Date.UTC(2026, 10, 23),
};

describe('stampGpsMetadata (shared)', () => {
  it('fills the columns the layer has and leaves form answers alone', () => {
    const out = stampGpsMetadata([field('accuracy'), field('alt'), field('note', 'string')], { alt: 5 }, fix);
    expect(out).toEqual({ accuracy: 4, alt: 5 });
  });

  it('does nothing without a fix', () => {
    expect(stampGpsMetadata([field('accuracy')], { a: 1 }, null)).toEqual({ a: 1 });
  });

  it("stamps the phone's own satellite count but not receiver-only columns", () => {
    const out = stampGpsMetadata(
      [field('num_sats'), field('hdop'), field('position_source_type', 'string')],
      {},
      { ...fix, satellites: 9 },
    );
    expect(out).toEqual({ num_sats: 9, position_source_type: 'browser-geolocation' });
  });

  it('recognises the aliases', () => {
    expect(classifyGpsField('_GPS_LAT')).toBe('latitude');
    expect(classifyGpsField('colour')).toBeNull();
  });
});
