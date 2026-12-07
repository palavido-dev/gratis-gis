// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Date-and-time answers. A `<input type="datetime-local">` speaks naive
 * wall-clock text ("2026-12-06T14:40"); the stored value carries the
 * device's UTC offset ("2026-12-06T14:40:00-05:00") so it means one
 * moment to every reader. These two helpers convert between them.
 * A stored value with no offset (a form answer from before offsets
 * were stamped) is shown as written, and stamped on the next edit.
 */

const HAS_ZONE = /(Z|[+-]\d{2}:?\d{2})$/;
const NAIVE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/;
const BARE_DAY = /^\d{4}-\d{2}-\d{2}$/;

function pad(n: number): string {
  return String(Math.trunc(Math.abs(n))).padStart(2, '0');
}

/** Stored value to the text a datetime-local input shows, in the viewer's zone. */
export function toLocalInputValue(stored: unknown): string {
  if (typeof stored !== 'string' || stored.trim() === '') return '';
  const raw = stored.trim();
  // A day stored before the field had a time is that day at midnight.
  if (BARE_DAY.test(raw)) return `${raw}T00:00`;
  if (!HAS_ZONE.test(raw)) {
    const m = NAIVE.exec(raw);
    return m ? `${m[1]}T${m[2]}` : '';
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** What a datetime-local input typed, to the stored value with this device's offset. */
export function fromLocalInputValue(input: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(input);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0);
  if (Number.isNaN(d.getTime())) return null;
  // getTimezoneOffset is minutes behind UTC, so UTC-5 gives +300.
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  // Built from the resolved Date, not the typed text, so a time inside a
  // spring-forward gap (02:30 that never happened) is stored as the
  // moment the clock really showed (03:30), as the Android app does.
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

// Midnight UTC by its text. A 4 PM Pacific visit ("T16:00:00-08:00") is the
// same moment, but it is a time someone typed, not a day written as an instant.
const MIDNIGHT_UTC_TEXT = /T00:00(:00(\.0+)?)?(Z|[+-]00:?00)$/;

const TIMED_VALUE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/**
 * A stored date-and-time value (ISO 8601 with an offset) as text in the
 * viewer's own time zone, or null when the value is anything else. Used
 * by popups, tables and labels, which know a value only by its shape.
 */
export function formatTimedValue(
  value: unknown,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions = { dateStyle: 'medium', timeStyle: 'short' },
): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!TIMED_VALUE.test(raw)) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return null;
  try {
    // Exactly midnight UTC is a plain date written as an instant (an ArcGIS
    // import, applyEdits): show that day, not the evening before.
    if (MIDNIGHT_UTC_TEXT.test(raw)) {
      return new Intl.DateTimeFormat(locale, { dateStyle: options.dateStyle ?? 'medium', timeZone: 'UTC' }).format(d);
    }
    return new Intl.DateTimeFormat(locale, options).format(d);
  } catch {
    return null;
  }
}
