// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Who last set what a data collection lets collectors do.
 *
 * A write through a collection borrows the owner's right to edit the
 * layer. That is only sound when the person who chose the targets and
 * the collector access could edit those layers themselves. Ownership can
 * change hands, and a Manage share can change the settings, so the
 * server records who last changed them (`data.collectorAccessSetBy`) and
 * the grant is checked against that person too. The field is server
 * state: whatever a client sends for it is discarded.
 */
export const COLLECTOR_ACCESS_SET_BY = 'collectorAccessSetBy';

type Data = Record<string, unknown>;

function asData(v: unknown): Data {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Data) : {};
}

const GRANT_KEYS = ['collectorAccess', 'targets', 'mapId'] as const;

function sameGrantSettings(a: Data, b: Data): boolean {
  return GRANT_KEYS.every((k) => JSON.stringify(a[k] ?? null) === JSON.stringify(b[k] ?? null));
}

/** The person recorded as having set the grant settings, or null when none is. */
export function collectorAccessSetBy(data: unknown): string | null {
  const v = asData(data)[COLLECTOR_ACCESS_SET_BY];
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * The collection data to store after `editorId` writes `nextData` over
 * `prevData` (`prevData` null on create). The owner saving marks the
 * settings as theirs; anyone else who changes them becomes their author;
 * anyone else who saves without changing them keeps the previous author.
 */
export function stampCollectorAccessProvenance(input: {
  ownerId: string;
  editorId: string;
  prevData: unknown;
  nextData: unknown;
}): Data {
  const prev = asData(input.prevData);
  const next: Data = { ...asData(input.nextData) };
  delete next[COLLECTOR_ACCESS_SET_BY];
  if (input.editorId === input.ownerId || input.prevData === null) {
    next[COLLECTOR_ACCESS_SET_BY] = input.editorId;
    return next;
  }
  if (!sameGrantSettings(prev, next)) {
    next[COLLECTOR_ACCESS_SET_BY] = input.editorId;
  } else {
    const was = collectorAccessSetBy(prev);
    if (was) next[COLLECTOR_ACCESS_SET_BY] = was;
  }
  return next;
}

/**
 * The data to store when a collection changes hands. A collection with
 * no record is credited to the previous owner, so the new owner does not
 * inherit settings the previous owner could not have backed.
 */
export function collectorAccessOnReassign(data: unknown, prevOwnerId: string): Data {
  const d = { ...asData(data) };
  if (!collectorAccessSetBy(d)) d[COLLECTOR_ACCESS_SET_BY] = prevOwnerId;
  return d;
}
