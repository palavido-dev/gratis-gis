// SPDX-License-Identifier: AGPL-3.0-or-later
import { isMultiTenant } from './tenancy.js';

/**
 * How many of a process's work slots one organization may hold at once.
 *
 * Print renders, report PDFs and GeoParquet exports turn requests away
 * when every slot is taken. With many organizations on one install, one
 * of them firing twenty requests would take every slot and turn the
 * others away. In many-org mode no organization may hold more than half
 * the slots (rounded up, at least one), so there are always slots left
 * for the rest. With one organization there is no limit beyond the slot
 * count itself.
 */
export function perOrgSlotLimit(total: number): number | null {
  if (!isMultiTenant()) return null;
  return Math.max(1, Math.ceil(total / 2));
}

/** Slots held per organization in this process. */
export class OrgSlots {
  private readonly held = new Map<string, number>();

  constructor(private readonly total: number) {}

  /** True when `orgId` has reached its share. */
  atShare(orgId: string): boolean {
    const limit = perOrgSlotLimit(this.total);
    return limit !== null && (this.held.get(orgId) ?? 0) >= limit;
  }

  take(orgId: string): void {
    this.held.set(orgId, (this.held.get(orgId) ?? 0) + 1);
  }

  release(orgId: string): void {
    const n = (this.held.get(orgId) ?? 0) - 1;
    if (n <= 0) this.held.delete(orgId);
    else this.held.set(orgId, n);
  }

  heldBy(orgId: string): number {
    return this.held.get(orgId) ?? 0;
  }
}
