// SPDX-License-Identifier: AGPL-3.0-or-later
import { HttpException, HttpStatus } from '@nestjs/common';

/** Thresholds that write an event, lowest first. */
export const THRESHOLDS = [80, 95, 100] as const;
/** A crossing is re-armed when usage falls this many points below it. */
export const REARM_POINTS = 5;

/** Error code clients look for. */
export const STORAGE_LIMIT_CODE = 'storage_limit_reached';

/** 413 with a stable code and the figures a client shows. */
export class StorageLimitReachedException extends HttpException {
  constructor(
    readonly used: number,
    readonly limit: number,
  ) {
    super(
      {
        statusCode: HttpStatus.PAYLOAD_TOO_LARGE,
        code: STORAGE_LIMIT_CODE,
        message: 'Storage is full. Free up space or ask for more to upload.',
        used,
        limit,
      },
      HttpStatus.PAYLOAD_TOO_LARGE,
    );
  }
}

/**
 * The most an org may hold. Field photo attachments (`graceable`) may
 * go `gracePct` percent past the limit so a crew in the field does not
 * lose a day; everything else stops at the limit.
 */
export function storageCap(limit: number, gracePct: number, graceable: boolean): number {
  if (!graceable) return limit;
  return limit + Math.floor((limit * Math.max(0, gracePct)) / 100);
}

/** Whether `bytes` more fit under `cap` given what is used and held. */
export function fitsUnder(used: number, held: number, bytes: number, cap: number): boolean {
  return used + held + bytes <= cap;
}

/**
 * Where the announced level (0, 80, 95 or 100) goes next. It first
 * steps down for every threshold usage has fallen REARM_POINTS below,
 * then steps up to the highest threshold now reached. `crossed` is
 * the level to announce, when the level went up.
 */
export function nextThresholdLevel(
  current: number,
  used: number,
  limit: number,
): { level: number; crossed: number | null } {
  if (limit <= 0) return { level: current, crossed: null };
  const pct = (used / limit) * 100;
  let level = current;
  while (level > 0 && pct < level - REARM_POINTS) {
    const i = THRESHOLDS.indexOf(level as (typeof THRESHOLDS)[number]);
    level = i <= 0 ? 0 : THRESHOLDS[i - 1]!;
  }
  let reached = 0;
  for (const t of THRESHOLDS) if (pct >= t) reached = t;
  if (reached > level) return { level: reached, crossed: reached };
  return { level, crossed: null };
}
