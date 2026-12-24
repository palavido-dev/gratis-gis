// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

/**
 * The field apps give every entry of a repeating group an id (`_eid`) while a record is on the phone, and key the
 * files taken for an entry to it (`visits[~3f9a].photo`). Neither belongs in what is stored. An app strips them
 * before it sends; this is the same strip on the server, for an older app that does not, and for a record that
 * sat on a phone from before the fix. A property whose name is an entry key is refused: it is a file answer an
 * older app made up from a key it did not know how to place.
 */
export const ENTRY_ID_KEY = '_eid';

export function stripEntryIds<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => stripEntryIds(v)) as unknown as T;
  if (value !== null && typeof value === 'object') {
    // fromEntries defines each key as an own property, so a key such as __proto__ stays plain data.
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => k !== ENTRY_ID_KEY)
        .map(([k, v]) => [k, stripEntryIds(v)]),
    ) as T;
  }
  return value;
}

/** The properties a write carries, without entry ids; a property named like an entry file key is refused. */
export function cleanEntryProperties(
  properties: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (properties === undefined) return undefined;
  for (const name of Object.keys(properties)) {
    if (name.includes('[~')) {
      throw new BadRequestException(
        `The property "${name.slice(0, 60)}" names an entry of a repeating group by the field app's own key. Update the app, or send the file inside the entry.`,
      );
    }
  }
  return stripEntryIds(properties);
}
