// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PORTAL_DISABLE_SAMPLE_DATA: turns off the one-click sample data and
 * showcase seeders. Off by default. Meant for a shared demo or test
 * portal where every tester login can publish items and repeated
 * seeding would pile duplicate rows onto curated content.
 *
 * Read per call so a compose restart flips it without a rebuild.
 */
export function isSampleDataDisabled(): boolean {
  const raw = (process.env.PORTAL_DISABLE_SAMPLE_DATA ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

export const SAMPLE_DATA_DISABLED_MESSAGE =
  'Loading sample data is turned off on this portal (PORTAL_DISABLE_SAMPLE_DATA is set). Ask an operator if you need it.';
