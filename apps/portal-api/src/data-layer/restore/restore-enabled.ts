// SPDX-License-Identifier: AGPL-3.0-or-later
import { NotFoundException } from '@nestjs/common';

/**
 * PORTAL_RESTORE_TO_A_TIME: turns on the Restore to a time API. Off by
 * default: the feature has no screens yet, and it stays hidden from every
 * install until the whole flow works. With it off every restore route
 * answers as if it did not exist (404).
 *
 * Read per call so a compose restart flips it without a rebuild.
 *
 * Only portal-api reads it. The portal-worker, which runs restores and
 * undos of more than 500 records, does not: a job already queued keeps
 * running if the switch is turned off, though no route can show it.
 */
export function isRestoreEnabled(): boolean {
  const raw = (process.env.PORTAL_RESTORE_TO_A_TIME ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

/** Throws the same 404 an unknown route gives, unless the switch is on. */
export function assertRestoreEnabled(): void {
  if (!isRestoreEnabled()) throw new NotFoundException('Cannot GET this route');
}
