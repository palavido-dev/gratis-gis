// SPDX-License-Identifier: AGPL-3.0-or-later
import { ForbiddenException } from '@nestjs/common';
import { ownEditRemainingMs } from '@gratis-gis/shared-types';

/**
 * The own-edit window of a data collection, applied to the feature
 * routes (#973).
 *
 * `window` is the deployment's ISO 8601 duration, or null when a
 * collector may not edit a record once it is submitted. It reaches the
 * routes through the `x-data-collection-id` header, resolved by
 * `linkedDataCollection`, and only limits a caller whose edit scope is
 * "own rows": owners, admins and all-rows editors are not affected.
 *
 * The clock is the server's. `_created_at` is the transaction time of
 * the record's create observation, so a device with a wrong date can
 * neither extend nor cut the window.
 */
export interface OwnEditWindow {
  window: string | null;
  /**
   * Apply the window to every row the caller reaches, not only to a
   * caller limited to their own rows. Set for a write through a data
   * collection that lets people change everyone's records.
   */
  allRows?: true;
}

/** Property carrying the time left, in milliseconds (0 = closed). */
export const EDIT_WINDOW_REMAINING_KEY = '_edit_window_remaining_ms';

export const OWN_EDIT_WINDOW_CLOSED = 'own_edit_window_closed';

/** Milliseconds left for one feature, or null when it has no creation time. */
export function featureEditWindowRemainingMs(
  properties: Record<string, unknown> | null | undefined,
  win: OwnEditWindow,
  now: Date = new Date(),
): number | null {
  const created = properties?.['_created_at'];
  if (typeof created !== 'string') return null;
  return ownEditRemainingMs(created, win.window, now);
}

/**
 * Refuse an update or delete of a record whose window has closed.
 * A record with no readable creation time is refused too: failing
 * closed beats an edit that cannot be shown to be inside the window.
 */
export function assertInsideOwnEditWindow(
  properties: Record<string, unknown> | null | undefined,
  win: OwnEditWindow | undefined,
  now: Date = new Date(),
): void {
  if (win === undefined) return;
  const left = featureEditWindowRemainingMs(properties, win, now);
  if (left !== null && left > 0) return;
  throw new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: OWN_EDIT_WINDOW_CLOSED,
    message:
      win.window === null
        ? 'This deployment does not allow editing a record after it was submitted.'
        : `The window for editing your own records (${win.window}) has closed for this one.`,
  });
}

/**
 * Add the time left to every feature of a read: the time left for the
 * caller's own records, 0 for anyone else's. Returns new objects;
 * the engine's records are not mutated.
 */
export function withEditWindow<
  F extends { properties?: Record<string, unknown> | null },
>(
  features: F[],
  win: OwnEditWindow,
  userId: string,
  now: Date = new Date(),
): F[] {
  return features.map((f) => {
    // The read scope can be wider than the edit scope, so a record
    // the caller did not create is shown as closed, never as time left,
    // unless the window covers every row.
    if (!win.allRows && f.properties?.['_created_by'] !== userId) {
      return {
        ...f,
        properties: { ...f.properties, [EDIT_WINDOW_REMAINING_KEY]: 0 },
      };
    }
    const left = featureEditWindowRemainingMs(f.properties, win, now);
    if (left === null) return f;
    return { ...f, properties: { ...f.properties, [EDIT_WINDOW_REMAINING_KEY]: left } };
  });
}
