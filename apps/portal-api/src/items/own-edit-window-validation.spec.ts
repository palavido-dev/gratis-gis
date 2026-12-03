// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { assertRenderSafeData } from './items.service.js';

const MAP = '41000000-0000-4000-8000-000000000001';

describe('data_collection ownEditWindow validation', () => {
  it.each([undefined, null, 'P7D', 'PT12H', 'P1Y'])('accepts %p', (v) => {
    const data = { mapId: MAP, ...(v === undefined ? {} : { ownEditWindow: v }) };
    expect(() => assertRenderSafeData('data_collection', data)).not.toThrow();
  });

  it.each(['', 'forever', '30', 'P0D', 'P-1D', 'P99Y', 30, true])(
    'rejects %p',
    (v) => {
      expect(() =>
        assertRenderSafeData('data_collection', { mapId: MAP, ownEditWindow: v }),
      ).toThrow(BadRequestException);
    },
  );

  it('does not look at other item types', () => {
    expect(() =>
      assertRenderSafeData('map', { ownEditWindow: 'forever' }),
    ).not.toThrow();
  });
});
