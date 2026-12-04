// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  classifyGpsField,
  evaluateFix,
  GPS_ACCURACY_FIELD,
  GPS_BELOW_REQUIREMENT_FIELD,
  type FeatureField,
} from '@gratis-gis/shared-types';

/**
 * Apply a data collection's GPS accuracy requirement to features being
 * appended through it (contract: plan/gps-accuracy-contract.md).
 *
 * A client flags its own points against the stricter of the collection's
 * requirement and the person's. The server cannot see the person's
 * setting, so it only checks the collection's: when the stored accuracy
 * is worse than the requirement it sets `gps_below_requirement`. It
 * never clears a flag the client set, and it leaves a feature alone
 * when the layer has no such column or the client sent no accuracy (an
 * older client, or a point placed by hand).
 */
/**
 * The columns that record how a point was captured and whether it needs
 * review: the flag, and the accuracy it is judged from.
 */
export function gpsReviewFieldNames(
  fields: ReadonlyArray<Pick<FeatureField, 'name'>>,
): Set<string> {
  const names = new Set<string>([GPS_BELOW_REQUIREMENT_FIELD]);
  for (const f of fields) {
    if (classifyGpsField(f.name) === 'h_accuracy') names.add(f.name);
  }
  return names;
}

/**
 * Who may change the GPS review fields on an existing record: the
 * layer's owner and organisation admins. Collectors, and editors with
 * a share, may not, whatever their row scope; the flag is how a
 * reviewer finds points to look at, so the people who captured them
 * must not be able to clear it. There is no reviewer role yet.
 */
export function canEditGpsReviewFields(
  user: { id: string; orgRole: string },
  item: { ownerId: string },
): boolean {
  return user.id === item.ownerId || user.orgRole === 'admin';
}

/**
 * Drop the GPS review fields from a patch made by someone who may not
 * change them (see canEditGpsReviewFields).
 */
export function withoutGpsReviewFields(
  fields: ReadonlyArray<Pick<FeatureField, 'name'>>,
  properties: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!properties) return properties;
  const protectedNames = gpsReviewFieldNames(fields);
  const kept = Object.entries(properties).filter(
    ([k]) =>
      !protectedNames.has(k) && k !== '__proto__' && k !== 'constructor' && k !== 'prototype',
  );
  return Object.fromEntries(kept);
}

export function applyAccuracyRequirement<F extends { properties?: Record<string, unknown> }>(
  fields: ReadonlyArray<Pick<FeatureField, 'name'>>,
  features: F[],
  requiredM: number | null,
): F[] {
  if (requiredM === null) return features;
  if (!fields.some((f) => f.name === GPS_BELOW_REQUIREMENT_FIELD)) return features;
  // Prefer the column the portal creates over a look-alike name.
  const accuracyField =
    fields.find((f) => f.name === GPS_ACCURACY_FIELD)?.name ??
    fields.find((f) => classifyGpsField(f.name) === 'h_accuracy')?.name;
  if (!accuracyField) return features;
  return features.map((feature) => {
    const props = feature.properties;
    if (!props) return feature;
    if (props[GPS_BELOW_REQUIREMENT_FIELD] === true) return feature;
    const acc = props[accuracyField];
    if (typeof acc !== 'number' || !Number.isFinite(acc)) return feature;
    if (!evaluateFix(acc, requiredM).flag) return feature;
    return {
      ...feature,
      properties: { ...props, [GPS_BELOW_REQUIREMENT_FIELD]: true },
    };
  });
}
