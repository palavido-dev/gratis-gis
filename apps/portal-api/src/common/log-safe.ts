// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Make a user-influenced value safe to put in a log line: control
 * characters (CR, LF, tab, escape) become a space and the value is
 * capped, so one request cannot forge or split a log entry.
 */
export function logSafe(value: unknown, max = 200): string {
  const s = typeof value === 'string' ? value : String(value ?? '');
  return s
    .replace(/[\r\n]/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .slice(0, max);
}
