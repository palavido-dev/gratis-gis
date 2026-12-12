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

  it('is on unless the operator turns it off', () => {
    expect(isMapBooksEnabled({})).toBe(true);
    expect(isMapBooksEnabled({ PORTAL_MAP_BOOKS_ENABLED: '' })).toBe(true);
    expect(isMapBooksEnabled({ PORTAL_MAP_BOOKS_ENABLED: '1' })).toBe(true);
    expect(isMapBooksEnabled({ PORTAL_MAP_BOOKS_ENABLED: '0' })).toBe(false);
    expect(isMapBooksEnabled({ PORTAL_MAP_BOOKS_ENABLED: ' Off ' })).toBe(false);
    expect(isMapBooksEnabled({ PORTAL_MAP_BOOKS_ENABLED: 'false' })).toBe(false);
  });

  it('answers 404 while off and lets requests through when on', () => {
    process.env.PORTAL_MAP_BOOKS_ENABLED = '0';
    expect(() => new MapBooksEnabledGuard().canActivate()).toThrow(NotFoundException);
    delete process.env.PORTAL_MAP_BOOKS_ENABLED;
    expect(new MapBooksEnabledGuard().canActivate()).toBe(true);
  });
});
