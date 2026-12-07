// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PORTAL_DISABLE_SAMPLE_DATA hides the "Load sample data" and
 * showcase buttons. The API refuses the calls as well; this only
 * keeps the UI from offering them. Server components only.
 */
export function sampleDataDisabled(): boolean {
  const raw = (process.env.PORTAL_DISABLE_SAMPLE_DATA ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}
