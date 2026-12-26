// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The name to show for a data layer's sublayer. The portal's own editor
 * always writes `label`, but the item API stores whatever a client sends,
 * so a layer made through it (a script, a plugin) can arrive with only
 * `name`, or with neither. A dashboard tile then read "Count of Assets /
 * undefined". Falls back to the slug, then the id, and never to the word
 * "undefined".
 */
export function sublayerLabel(sub: {
  id: string;
  label?: string | null;
  name?: string | null;
}): string {
  return sub.label?.trim() || sub.name?.trim() || sub.id;
}
