// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Shared pick list: a named, authoritative list of coded values that
 * can be referenced from feature-service field domains, form choices,
 * dashboard filters, etc. Versioned on the data blob so future shape
 * changes can be detected without inspecting keys.
 *
 * Design notes:
 *  - `code` is the persisted value (what lands in a PostGIS column or
 *    form response). `label` is the human-facing display. `description`
 *    is optional flavour text surfaced in tooltips.
 *  - Codes are unique within a list. The UI and server both validate
 *    this at write time; do not rely on consumers to de-dupe.
 *  - `sort` is the stable display order. Adding a row appends to the
 *    end; drag-reorder rewrites the whole sequence. Reordering doesn't
 *    alter the list's identity: downstream references still resolve.
 *  - We intentionally skip hierarchy (parent/child cascading) for v1.
 *    It can slot in later as an optional `parentCode?: string` without
 *    breaking consumers, which was the design goal of pinning a
 *    version on the root.
 */
export type PickListDataVersion = 3;

export interface PickListEntry {
  /** Stable code written to databases / form responses. */
  code: string;
  /** Human-facing label shown to end users. */
  label: string;
  /** Optional long-form description (tooltip, help text). */
  description?: string;
  /**
   * Values of the list's extra columns, by column key (see
   * `PickListData.columns`). A species list can carry a common name and
   * a scientific name beside the code. Layer rules read these as
   * `lookup(layer('Species'), 'code', {{species}}, 'common_name')`.
   * Keys that are not declared columns are ignored.
   */
  values?: Record<string, string>;
}

/** An extra column of a pick list. */
export interface PickListColumn {
  /** Stable name rules use. Lowercase letters, digits, underscore. */
  key: string;
  /** Heading shown in the editor. */
  label: string;
}

/** Names a column cannot take: the three built-in ones. */
export const PICK_LIST_RESERVED_COLUMNS: readonly string[] = ['code', 'label', 'description'];
export const MAX_PICK_LIST_COLUMNS = 8;
export const PICK_LIST_COLUMN_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;

/** A column key made from a heading: "Common name" -> "common_name". */
export function pickListColumnKey(label: string): string {
  // Runs of anything that is not a letter or digit become one underscore;
  // leading digits and underscores and trailing underscores are dropped.
  // Done with a scan, not a regex on the edges, so it stays linear.
  let out = '';
  let pendingGap = false;
  for (const ch of label.trim().toLowerCase()) {
    const isLetter = ch >= 'a' && ch <= 'z';
    const isDigit = ch >= '0' && ch <= '9';
    if (isLetter || (isDigit && out !== '')) {
      if (pendingGap && out !== '') out += '_';
      pendingGap = false;
      out += ch;
    } else {
      pendingGap = true;
    }
  }
  out = out.slice(0, 40);
  return out.endsWith('_') ? out.slice(0, -1) : out;
}

/** Problems with a list's extra columns; empty means fit to store. */
export function pickListColumnProblems(columns: readonly PickListColumn[] | undefined): string[] {
  const out: string[] = [];
  if (!columns) return out;
  if (columns.length > MAX_PICK_LIST_COLUMNS) out.push(`At most ${MAX_PICK_LIST_COLUMNS} extra columns`);
  const seen = new Set<string>();
  for (const c of columns) {
    if (!c || typeof c.key !== 'string' || !PICK_LIST_COLUMN_KEY_RE.test(c.key)) {
      out.push(`"${c?.label ?? ''}" is not a usable column name (letters, digits and underscores, starting with a letter)`);
      continue;
    }
    if (PICK_LIST_RESERVED_COLUMNS.includes(c.key)) out.push(`"${c.key}" is already a built-in column`);
    if (seen.has(c.key)) out.push(`Two columns are named "${c.key}"`);
    seen.add(c.key);
    if (!c.label?.trim()) out.push(`Column "${c.key}" needs a heading`);
  }
  return out;
}

/**
 * One entry as a flat row a rule can read: the built-in columns and
 * the declared extra ones. Undeclared keys are left out.
 */
export function pickListRuleRow(
  entry: PickListEntry,
  columns: readonly PickListColumn[] | undefined,
): Record<string, unknown> {
  // Built with fromEntries, which defines own properties and never reaches
  // the prototype setter, whatever a column key is.
  const entries: Array<[string, unknown]> = [
    ['code', entry.code],
    ['label', entry.label],
  ];
  if (entry.description !== undefined) entries.push(['description', entry.description]);
  for (const c of columns ?? []) entries.push([c.key, pickListValue(entry, c.key)]);
  return Object.fromEntries(entries);
}

/** An entry's value for an extra column; '' when it has none. Own properties only. */
export function pickListValue(entry: PickListEntry, key: string): string {
  const v = entry.values && Object.prototype.hasOwnProperty.call(entry.values, key) ? entry.values[key] : undefined;
  return typeof v === 'string' ? v : '';
}

export interface PickListData {
  version: PickListDataVersion;
  entries: PickListEntry[];
  /** Extra columns beside code, label and description. Absent means none. */
  columns?: PickListColumn[];
  /**
   * Optional note / source / maintainer reminder shown in the editor.
   * Not displayed to end users; authors only.
   */
  note?: string;
}

export const DEFAULT_PICK_LIST: PickListData = {
  version: 3,
  entries: [],
};

/**
 * Narrow unknown JSON to a PickListData if it looks right. Lenient on
 * optional fields and version bumps so older blobs still read: the
 * UI can then offer a migration on save.
 */
export function isPickListData(value: unknown): value is PickListData {
  if (!value || typeof value !== 'object') return false;
  const v = value as { version?: unknown; entries?: unknown };
  if (typeof v.version !== 'number') return false;
  if (!Array.isArray(v.entries)) return false;
  return v.entries.every(
    (e): e is PickListEntry =>
      !!e &&
      typeof e === 'object' &&
      typeof (e as PickListEntry).code === 'string' &&
      typeof (e as PickListEntry).label === 'string',
  );
}
