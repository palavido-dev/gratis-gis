// SPDX-License-Identifier: AGPL-3.0-or-later
import type { DataLayerData } from '@gratis-gis/shared-types';
import { withGpsReviewColumns } from './gps-review-columns';

const f = (name: string) => ({ name, label: name, type: 'string' as const, nullable: true });

function layerData(fields: ReturnType<typeof f>[], geometryType: 'point' | null): DataLayerData {
  return {
    version: 3,
    storageType: 'postgis',
    layers: [{ id: 'a', label: 'A', geometryType, fields }],
  } as unknown as DataLayerData;
}

describe('withGpsReviewColumns', () => {
  it('adds both columns to a spatial layer', () => {
    const out = withGpsReviewColumns(layerData([f('note')], 'point')) as {
      layers: Array<{ fields: Array<{ name: string }> }>;
    };
    expect(out.layers[0]!.fields.map((x) => x.name)).toEqual([
      'note',
      'gps_accuracy_m',
      'gps_below_requirement',
    ]);
  });

  it('adds only what is missing', () => {
    const out = withGpsReviewColumns(layerData([f('gps_accuracy_m')], 'point')) as {
      layers: Array<{ fields: Array<{ name: string }> }>;
    };
    expect(out.layers[0]!.fields.map((x) => x.name)).toEqual([
      'gps_accuracy_m',
      'gps_below_requirement',
    ]);
  });

  it('changes nothing when both exist, and skips tables', () => {
    expect(
      withGpsReviewColumns(layerData([f('gps_accuracy_m'), f('gps_below_requirement')], 'point')),
    ).toBeNull();
    expect(withGpsReviewColumns(layerData([f('note')], null))).toBeNull();
  });

  it('leaves non-v3 layers alone', () => {
    expect(withGpsReviewColumns({ version: 1 } as unknown as DataLayerData)).toBeNull();
  });
});
