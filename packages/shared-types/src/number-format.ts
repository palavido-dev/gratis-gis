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
