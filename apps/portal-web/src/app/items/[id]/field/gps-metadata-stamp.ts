// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * GPS metadata stamping for field-runtime feature inserts (#225 item 3).
 *
 * The rule (which columns, which aliases, never overwrite a form value)
 * lives in `packages/shared-types/src/gps-metadata-stamp.ts` so the web
 * client and the field engine, and through it the Android app, stamp
 * identically. This file keeps the import path the runtime uses.
 */
export { classifyGpsField, stampGpsMetadata } from '@gratis-gis/shared-types';
