// SPDX-License-Identifier: AGPL-3.0-or-later
import { checkOrgSlug, slugProblemMessage } from '../common/org-slug.js';
import { isValidTimeZone } from '../expressions/time-zone.js';
import type { CreateOrgDto } from './operator.dto.js';
import { OperatorError } from './operator-error.js';
import type { ProvisionInput } from './provisioning.service.js';

/**
 * The checks on a create call that need no database, shared by the
 * HTTP route and the command line. Throws a 422 for a slug or time
 * zone that cannot be used.
 */
export function createInputFrom(dto: CreateOrgDto): ProvisionInput {
  const slug = checkOrgSlug(dto.slug);
  if (!slug.ok) throw new OperatorError(422, 'slug_invalid', slugProblemMessage(slug.problem));
  if (dto.timeZone !== undefined && !isValidTimeZone(dto.timeZone)) {
    throw new OperatorError(422, 'time_zone_invalid', 'That time zone is not known.');
  }
  return {
    slug: slug.slug,
    name: dto.name,
    region: dto.region,
    plan: dto.plan,
    ownerEmail: dto.ownerEmail,
    ownerName: dto.ownerName,
    externalRef: dto.externalRef,
    timeZone: dto.timeZone,
    startState: dto.startState ?? 'active',
  };
}
