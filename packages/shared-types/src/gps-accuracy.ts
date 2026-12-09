// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The GPS accuracy rule for data collection (contract:
 * plan/gps-accuracy-contract.md).
 *
 * The collection's owner sets a required horizontal accuracy in metres.
 * A person using the app may make it stricter on their own device and
 * never looser. A point captured from a fix worse than the requirement,
 * or with no fix when a fix was intended, can still be saved after a
 * warning; it is flagged so someone can review it later.
 *
 * One implementation, used by the web client, the field engine (and so
 * the Android app) and the API.
 */

/** Smallest and largest requirement an owner may set, in metres. */
export const GPS_ACCURACY_MIN_M = 0.1;
export const GPS_ACCURACY_MAX_M = 1000;

/** A collection's accuracy setting, as stored on the data collection. */
export interface GpsAccuracySetting {
  /** Metres of horizontal accuracy. Null or absent means no requirement. */
  requiredM?: number | null;
}

/** True for a requirement an owner may store. */
export function isValidRequiredAccuracy(v: unknown): v is number {
  return (
    typeof v === 'number' &&
    Number.isFinite(v) &&
    v >= GPS_ACCURACY_MIN_M &&
    v <= GPS_ACCURACY_MAX_M
  );
}

/** The collection's requirement in metres, or null when it sets none. */
export function collectionRequiredAccuracy(
  data: { gpsAccuracy?: GpsAccuracySetting | null } | null | undefined,
): number | null {
  const v = data?.gpsAccuracy?.requiredM;
  return isValidRequiredAccuracy(v) ? v : null;
}

/**
 * The requirement in force on a device: the stricter (smaller) of the
 * collection's and the person's own. Either may be absent. A personal
 * setting looser than the collection's has no effect, and neither does
 * one that is not a usable number.
 */
export function resolveRequiredAccuracy(
  collectionM: number | null | undefined,
  userM: number | null | undefined,
): number | null {
  const c = isValidRequiredAccuracy(collectionM) ? collectionM : null;
  const u = isValidRequiredAccuracy(userM) ? userM : null;
  if (c === null) return u;
  if (u === null) return c;
  return Math.min(c, u);
}

export interface FixVerdict {
  /** The fix meets the requirement (or there is none). */
  ok: boolean;
  /** Store `gps_below_requirement = true`. */
  flag: boolean;
  /** Why it fell short: the fix was too coarse, or there was none. */
  reason: 'accuracy' | 'no-fix' | null;
}

/**
 * Judge a fix against the requirement in force.
 *
 * `accuracyM` is the fix's horizontal accuracy, or null/undefined when
 * there was no fix (or the receiver did not report one) although a fix
 * was intended. With no requirement everything is fine. A reported
 * accuracy equal to the requirement passes.
 */
export function evaluateFix(
  accuracyM: number | null | undefined,
  requiredM: number | null,
): FixVerdict {
  if (requiredM === null) return { ok: true, flag: false, reason: null };
  if (accuracyM === null || accuracyM === undefined || !Number.isFinite(accuracyM)) {
    return { ok: false, flag: true, reason: 'no-fix' };
  }
  if (accuracyM > requiredM) return { ok: false, flag: true, reason: 'accuracy' };
  return { ok: true, flag: false, reason: null };
}

/** Attribute that holds the fix's horizontal accuracy in metres. */
export const GPS_ACCURACY_FIELD = 'gps_accuracy_m';
/** Attribute that is true when the point fell short of the requirement. */
export const GPS_BELOW_REQUIREMENT_FIELD = 'gps_below_requirement';
