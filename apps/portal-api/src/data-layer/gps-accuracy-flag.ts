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
 * Drop the GPS review fields from a patch made by someone who may only
 * edit their own rows. The flag and the accuracy it was judged from
 * record how the point was captured; a collector fixing a typo in
 * their own record must not be able to clear them. People who can edit
 * every row (the owner, an admin, a reviewer with an edit share) keep
 * the ability to change them.
 */
export function withoutGpsReviewFields(
  fields: ReadonlyArray<Pick<FeatureField, 'name'>>,
  properties: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!properties) return properties;
  const protectedNames = new Set<string>([GPS_BELOW_REQUIREMENT_FIELD]);
  for (const f of fields) {
    if (classifyGpsField(f.name) === 'h_accuracy') protectedNames.add(f.name);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(properties)) {
    if (!protectedNames.has(k)) out[k] = v;
  }
  return out;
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
