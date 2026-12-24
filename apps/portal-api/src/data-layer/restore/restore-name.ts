// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * What a record is called on the restore screens. A layer has no setting for
 * its title field, so this picks the field people would call the name: one
 * named like a name, a title or a label, or a name-like identifier. When no
 * field fits, the record is shown by the short form of its id only.
 */

type NameFieldCandidate = { name: string; label?: string; type?: string };

/** Field names, compared without case, spaces, dashes or underscores, in the order we prefer them. */
const PREFERRED = [
  'name',
  'title',
  'label',
  'sitename',
  'assetname',
  'featurename',
  'facilityname',
  'displayname',
  'site',
  'assetid',
  'siteid',
  'facilityid',
  'structureid',
  'assetnumber',
  'tag',
];

const TEXTUAL = new Set(['string', 'text', undefined]);

const squash = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The name of the field to show as the record's name, or null when none fits. */
export function pickNameField(fields: NameFieldCandidate[] | undefined | null): string | null {
  if (!fields || fields.length === 0) return null;
  const usable = fields.filter((f) => TEXTUAL.has(f.type) || f.type === 'integer');
  for (const want of PREFERRED) {
    const hit = usable.find((f) => squash(f.name) === want || squash(f.label ?? '') === want);
    if (hit) return hit.name;
  }
  const endsWith = usable.find((f) => TEXTUAL.has(f.type) && /(name|title)$/.test(squash(f.name)));
  return endsWith ? endsWith.name : null;
}

/** A value as it reads in a list: trimmed, one line, not too long; null when empty. */
export function recordName(v: unknown): string | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  if (s === '') return null;
  return s.length > 60 ? `${s.slice(0, 59)}…` : s;
}
