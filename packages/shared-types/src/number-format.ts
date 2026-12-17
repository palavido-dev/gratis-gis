// SPDX-License-Identifier: AGPL-3.0-or-later
import type { NumberFormat } from './custom-app';

/** A digit count Intl.NumberFormat and toFixed both accept. */
export function clampDigits(n: number, max = 20): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(0, Math.floor(n)));
}

/**
 * Render a number the way an author's NumberFormat asks. Shared by the
 * indicator, What's Here and the What's Here PDF so one figure reads
 * the same on screen, on paper and in a spreadsheet (#858).
 *
 * Compact mode is opt-in: "1,240 permits" is more useful than "1.2K
 * permits", and rounding a number the reader will act on is a small
 * betrayal.
 */
export function formatNumberValue(
  value: number,
  fmt: NumberFormat | undefined,
  locale = 'en',
): string {
  const opts: Intl.NumberFormatOptions = { useGrouping: fmt?.grouping !== false };
  // A saved value outside 0..20 makes Intl throw a RangeError.
  const decimals =
    fmt?.decimals !== undefined && Number.isFinite(fmt.decimals)
      ? clampDigits(fmt.decimals)
      : undefined;
  if (fmt?.compact) {
    opts.notation = 'compact';
    opts.maximumFractionDigits = decimals ?? 1;
  } else if (decimals !== undefined) {
    opts.minimumFractionDigits = decimals;
    opts.maximumFractionDigits = decimals;
  } else if (Number.isInteger(value) || Math.abs(value) >= 1000) {
    // Integers and anything past a thousand print bare. Below a
    // thousand the fraction usually is the point (a mean depth of
    // 12.75).
    opts.maximumFractionDigits = 0;
  } else {
    opts.maximumFractionDigits = 2;
  }
  const body = new Intl.NumberFormat(locale, opts).format(value);
  return `${fmt?.prefix ?? ''}${body}${fmt?.suffix ?? ''}`;
}

/**
 * A field's value as text for a popup or table cell. Numbers follow the
 * field's display settings and the viewer's locale (pt-BR reads
 * 1.234,56); with no settings a number keeps every digit it was stored
 * with and no thousands separator, so an id or a year never grows a
 * separator. Returns null when this is not a number, so the caller
 * keeps its own text for it.
 */
export function formatFieldNumber(
  value: unknown,
  field: { type?: string; display?: { decimals?: number; grouping?: boolean } | undefined } | undefined,
  locale = 'en',
): string | null {
  if (field?.type !== 'number') return null;
  let n: number;
  if (typeof value === 'number') n = value;
  else if (typeof value === 'string' && value.trim() !== '') n = Number(value);
  else return null;
  if (!Number.isFinite(n)) return null;
  const d = field.display;
  const decimals = d?.decimals !== undefined && Number.isFinite(d.decimals) ? Math.min(10, clampDigits(d.decimals)) : undefined;
  const opts: Intl.NumberFormatOptions = { useGrouping: d?.grouping === true };
  if (decimals !== undefined) {
    opts.minimumFractionDigits = decimals;
    opts.maximumFractionDigits = decimals;
  } else {
    opts.maximumFractionDigits = 20;
  }
  try {
    return new Intl.NumberFormat(locale, opts).format(n);
  } catch {
    return null;
  }
}

/**
 * Read a number a person typed, accepting the decimal mark of their
 * language ("1.234,56" in pt-BR, "1,234.56" in English). Returns null
 * when the text is not a number. A lone separator with three digits
 * after it is read as a thousands mark in a language that groups with
 * it, otherwise as the decimal mark.
 */
export function parseLocalizedNumber(text: string, locale = 'en'): number | null {
  let s = text.trim().replace(/[\s\u00a0\u202f]/g, '');
  if (s === '') return null;
  let group = ',';
  let decimal = '.';
  try {
    const parts = new Intl.NumberFormat(locale).formatToParts(12345.6);
    group = parts.find((p) => p.type === 'group')?.value ?? ',';
    decimal = parts.find((p) => p.type === 'decimal')?.value ?? '.';
  } catch {
    /* keep English marks */
  }
  const lastDec = s.lastIndexOf(decimal);
  const lastGrp = group ? s.lastIndexOf(group) : -1;
  if (lastDec >= 0 && lastGrp > lastDec) return null;
  if (lastGrp >= 0 && lastDec < 0) {
    // Only the grouping mark. Groups of three digits read as thousands.
    const pieces = s.split(group);
    const zeroLead = /^[-+]?0+$/.test(pieces[0]!);
    const grouped =
      !zeroLead && pieces.slice(1).every((p) => /^\d{3}$/.test(p)) && /^[-+]?\d{1,3}$/.test(pieces[0]!);
    if (grouped) {
      s = pieces.join('');
    } else if (zeroLead && pieces.length === 2 && /^\d+$/.test(pieces[1]!)) {
      // 0,125 can only be a decimal: a thousands group never starts with 0.
      s = `${pieces[0]}.${pieces[1]}`;
    } else if (group === '.' && /^[-+]?\d*\.\d+$/.test(s)) {
      // An English decimal point typed where the language groups with a dot.
    } else {
      return null;
    }
  } else {
    if (group) s = s.split(group).join('');
    if (decimal !== '.') {
      if (s.includes('.') && lastDec < 0) {
        // English decimal point typed where the language uses a comma.
        if (!/^[-+]?\d*\.\d+$/.test(s)) return null;
      } else {
        s = s.replace(decimal, '.');
      }
    }
  }
  if (!/^[-+]?(\d+(?:\.\d*)?|\.\d+)(e[-+]?\d+)?$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
