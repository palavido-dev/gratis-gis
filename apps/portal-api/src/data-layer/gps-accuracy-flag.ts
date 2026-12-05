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
 * Who may change the GPS review fields on any record: the layer's
 * owner and organisation admins. Everyone else may change them only on
 * rows they created (the service enforces that), never on a peer's
 * row, and never in bulk. There is no separate reviewer role (Matt,
 * Dec 5).
 */
export function canEditGpsReviewFields(
  user: { id: string; orgRole: string },
  item: { ownerId: string },
): boolean {
  return user.id === item.ownerId || user.orgRole === 'admin';
}

/**
 * A patch with the GPS review fields removed when the row was created
 * by someone else. `names` is empty or undefined for people who may
 * change them anywhere (see canEditGpsReviewFields). Names compare
 * without regard to case, because an ArcGIS client may send them in
 * its own case.
 */
export function dropGpsReviewFieldsOnPeerRow(
  names: ReadonlySet<string> | undefined,
  properties: Record<string, unknown>,
  rowCreatedBy: unknown,
  userId: string,
): Record<string, unknown> {
  if (!names || names.size === 0 || rowCreatedBy === userId) return properties;
  const lower = new Set([...names].map((n) => n.toLowerCase()));
  return Object.fromEntries(Object.entries(properties).filter(([k]) => !lower.has(k.toLowerCase())));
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
