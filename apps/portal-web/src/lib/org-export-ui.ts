// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Small pure helpers behind the export pages (admin "Export" and the
 * user's "Download my items"). They live here, away from React, so
 * the rules that matter are covered by plain unit tests.
 */

export const LAYER_FORMATS = ['geojson', 'shapefile', 'gdb', 'geopackage', 'csv'] as const;
export type LayerFormat = (typeof LAYER_FORMATS)[number];

/** The `formats` value the API takes for the whole-organization archive. */
export const ARCHIVE_FORMAT = 'archive';

export type ExportStatus = 'queued' | 'building' | 'ready' | 'failed' | 'expired';

/** One export as `GET /org-exports` answers it. */
export interface OrgExportRow {
  id: string;
  scope: 'org' | 'user';
  formats: string[];
  status: ExportStatus;
  progress: { done: number; total: number; note: string | null };
  sizeBytes: number | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
}

/** Where each export page lives. */
export const ADMIN_EXPORT_PATH = '/admin/export';
export const MY_EXPORTS_PATH = '/profile/exports';

/** How long a download link works, as the API sets it (minutes). */
export const DOWNLOAD_LINK_MINUTES = 15;

export function isRunning(row: Pick<OrgExportRow, 'status'>): boolean {
  return row.status === 'queued' || row.status === 'building';
}

/** Whole percent done, or null when the total is not known yet. */
export function progressPercent(row: Pick<OrgExportRow, 'progress'>): number | null {
  const { done, total } = row.progress;
  if (!Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

/** Newest first; the list order the page shows. */
export function sortExports(rows: readonly OrgExportRow[]): OrgExportRow[] {
  return [...rows].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** The rows one page shows: an admin's list also holds their own exports. */
export function rowsForScope(
  rows: readonly OrgExportRow[],
  scope: 'org' | 'user',
): OrgExportRow[] {
  return sortExports(rows.filter((r) => r.scope === scope));
}

/** The request body for starting an export. Null when nothing is chosen. */
export function buildStartBody(
  scope: 'org' | 'user',
  kind: 'layers' | 'archive',
  formats: readonly string[],
): { scope: 'org' | 'user'; formats: string[] } | null {
  if (kind === 'archive') {
    // The archive is a whole-organization export and stands alone.
    return scope === 'org' ? { scope, formats: [ARCHIVE_FORMAT] } : null;
  }
  const chosen = LAYER_FORMATS.filter((f) => formats.includes(f));
  return chosen.length === 0 ? null : { scope, formats: [...chosen] };
}

/**
 * Whether the portal shows this page while the organization is
 * suspended. A suspended organization gets a full-page notice instead
 * of the app, but its admin must still reach the export page: the
 * notice promises that exports keep working. Only admins get this
 * far (members are refused at sign-in), so "Download my items" is
 * not on the list: the API refuses a suspended org's non-admins.
 */
export function pageAllowedWhenSuspended(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return pathname === ADMIN_EXPORT_PATH || pathname === `${ADMIN_EXPORT_PATH}/`;
}

/** The API's own sentence from an error body, or null. */
export function serverMessage(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const m = (body as { message?: unknown }).message;
  if (typeof m === 'string' && m.trim() !== '') return m;
  if (Array.isArray(m)) {
    const first = m.find((x): x is string => typeof x === 'string' && x.trim() !== '');
    return first ?? null;
  }
  return null;
}
