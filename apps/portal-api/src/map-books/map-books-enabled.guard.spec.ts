// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';

import { isMapBooksEnabled } from './map-books-config.js';
import { MapBooksEnabledGuard } from './map-books-enabled.guard.js';

describe('map books switch', () => {
  const saved = process.env.PORTAL_MAP_BOOKS_ENABLED;
  afterEach(() => {
    if (saved === undefined) delete process.env.PORTAL_MAP_BOOKS_ENABLED;
    else process.env.PORTAL_MAP_BOOKS_ENABLED = saved;
  });

  it('is off unless the operator sets it', () => {
    expect(isMapBooksEnabled({})).toBe(false);
    expect(isMapBooksEnabled({ PORTAL_MAP_BOOKS_ENABLED: '0' })).toBe(false);
    expect(isMapBooksEnabled({ PORTAL_MAP_BOOKS_ENABLED: '1' })).toBe(true);
    expect(isMapBooksEnabled({ PORTAL_MAP_BOOKS_ENABLED: ' True ' })).toBe(true);
  });

  it('answers 404 while off and lets requests through when on', () => {
    delete process.env.PORTAL_MAP_BOOKS_ENABLED;
    expect(() => new MapBooksEnabledGuard().canActivate()).toThrow(NotFoundException);
    process.env.PORTAL_MAP_BOOKS_ENABLED = '1';
    expect(new MapBooksEnabledGuard().canActivate()).toBe(true);
  });
});
