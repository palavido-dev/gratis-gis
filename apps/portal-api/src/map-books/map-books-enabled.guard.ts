// SPDX-License-Identifier: AGPL-3.0-or-later
import { CanActivate, Injectable, NotFoundException } from '@nestjs/common';

import { isMapBooksEnabled } from './map-books-config.js';

/** Every map book route answers 404 until the operator switches map books on. */
@Injectable()
export class MapBooksEnabledGuard implements CanActivate {
  canActivate(): boolean {
    if (!isMapBooksEnabled()) throw new NotFoundException();
    return true;
  }
}
