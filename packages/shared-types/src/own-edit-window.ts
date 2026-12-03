// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * The own-edit window of a data collection.
 *
 * A collector whose edit scope is "own rows" may change a record they
 * captured only for a while after the server received it. The window
 * is an ISO 8601 duration measured from the create observation's
 * server transaction time (`_created_at`), never from a device clock:
 * a phone with a wrong date must neither extend nor cut the window.
 *
 * Stored on `DataCollectionData.ownEditWindow`:
 *   - absent      -> DEFAULT_OWN_EDIT_WINDOW (P30D)
 *   - a duration  -> that long
 *   - null        -> no own-edit: a collector cannot change a record
 *                    after it was submitted
 */

/** The window used when a data collection does not set one. */
export const DEFAULT_OWN_EDIT_WINDOW = 'P30D';

/** The longest window accepted: ten years. */
const MAX_WINDOW_MS = 10 * 366 * 24 * 60 * 60 * 1000;

interface ParsedDuration {
  years: number;
  months: number;
  weeks: number;
  days: number;
  hours: number;
  minutes: number;
  seconds: number;
}

const DURATION_RE =
  /^P(?=\d|T\d)(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)W)?(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/;

/**
 * Parse an ISO 8601 duration (`P30D`, `P2W`, `PT36H`, `P1M`). Returns
 * null for anything that is not one: fractions, a bare `P`, a sign.
 */
export function parseIsoDuration(value: unknown): ParsedDuration | null {
  if (typeof value !== 'string') return null;
  const m = DURATION_RE.exec(value);
  if (!m) return null;
  const n = (i: number): number => (m[i] === undefined ? 0 : Number(m[i]));
  return {
    years: n(1),
    months: n(2),
    weeks: n(3),
    days: n(4),
    hours: n(5),
    minutes: n(6),
    seconds: n(7),
  };
}

/** The instant a window starting at `start` ends, or null if invalid. */
export function addIsoDuration(start: Date, duration: string): Date | null {
  const p = parseIsoDuration(duration);
  if (!p || Number.isNaN(start.getTime())) return null;
  // Calendar parts first (UTC, so a server in any zone agrees), then
  // the exact parts as milliseconds.
  const d = new Date(start.getTime());
  // Clamp the day so Jan 31 plus a month is the end of February,
  // not early March.
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCFullYear(d.getUTCFullYear() + p.years);
  d.setUTCMonth(d.getUTCMonth() + p.months);
  const last = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
  ).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  d.setUTCDate(d.getUTCDate() + p.weeks * 7 + p.days);
  const end = new Date(
    d.getTime() +
      p.hours * 3_600_000 +
      p.minutes * 60_000 +
      p.seconds * 1000,
  );
  return Number.isNaN(end.getTime()) ? null : end;
}

/** True when `value` is an acceptable stored window (not null). */
export function isValidOwnEditWindow(value: unknown): value is string {
  const p = parseIsoDuration(value);
  if (!p) return false;
  const total =
    addIsoDuration(new Date(0), value as string)?.getTime() ?? Number.NaN;
  return total > 0 && total <= MAX_WINDOW_MS;
}

/**
 * The window a data collection's data sets, as the stored duration or
 * null for "no own-edit". An unreadable stored value falls back to the
 * default rather than opening editing forever.
 */
export function resolveOwnEditWindow(
  data: { ownEditWindow?: unknown } | null | undefined,
): string | null {
  const raw = data?.ownEditWindow;
  if (raw === undefined) return DEFAULT_OWN_EDIT_WINDOW;
  if (raw === null) return null;
  return isValidOwnEditWindow(raw) ? raw : DEFAULT_OWN_EDIT_WINDOW;
}

/**
 * Milliseconds left in the window for a record the server received at
 * `createdAt`, clamped at 0. `window` null (no own-edit) is always 0.
 * Time comes from `now`, which the caller takes from the server clock.
 */
export function ownEditRemainingMs(
  createdAt: Date | string,
  window: string | null,
  now: Date,
): number {
  if (window === null) return 0;
  const start = createdAt instanceof Date ? createdAt : new Date(createdAt);
  const end = addIsoDuration(start, window);
  if (!end) return 0;
  return Math.max(0, end.getTime() - now.getTime());
}
