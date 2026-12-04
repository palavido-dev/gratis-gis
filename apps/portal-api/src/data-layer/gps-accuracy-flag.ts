// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  classifyGpsField,
  evaluateFix,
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
export function applyAccuracyRequirement<
  F extends { properties?: Record<string, unknown> },
>(
  fields: ReadonlyArray<Pick<FeatureField, 'name'>>,
  features: F[],
  requiredM: number | null,
): F[] {
  if (requiredM === null) return features;
  if (!fields.some((f) => f.name === GPS_BELOW_REQUIREMENT_FIELD)) return features;
  const accuracyField = fields.find(
    (f) => classifyGpsField(f.name) === 'h_accuracy',
  )?.name;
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
