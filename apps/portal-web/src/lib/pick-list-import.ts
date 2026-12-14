// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  MAX_PICK_LIST_COLUMNS,
  PICK_LIST_RESERVED_COLUMNS,
  pickListColumnKey,
  type PickListColumn,
  type PickListEntry,
} from '@gratis-gis/shared-types';

const CODE_HEADERS = ['code', 'value', 'key'];
const LABEL_HEADERS = ['label', 'name', 'display'];
const DESC_HEADERS = ['description', 'desc'];

export interface PickListImport {
  entries: PickListEntry[];
  /** The list's columns after the import: the existing ones plus any new headings. */
  columns: PickListColumn[];
  /** Headings that could not become a column (no Latin letters, a built-in name, or over the cap). */
  skippedHeadings: string[];
}

/**
 * Convert a string matrix into entries. Expects a header row with some
 * variant of code/label/description; falls back to positional (col 0 =
 * code, col 1 = label, col 2 = description) when no header is detected.
 * Any other heading becomes an extra column (reusing one the list already
 * has when the heading matches its key or label), up to the column cap.
 */
export function parsePickListMatrix(
  rows: string[][],
  existing: readonly PickListColumn[] = [],
): PickListImport {
  const columns = existing.slice();
  const skippedHeadings: string[] = [];
  if (rows.length === 0) return { entries: [], columns, skippedHeadings };
  const rawHeader = rows[0]!.map((h) => String(h).trim());
  const header = rawHeader.map((h) => h.toLowerCase());
  const known = new Set([...CODE_HEADERS, ...LABEL_HEADERS, ...DESC_HEADERS]);
  const looksLikeHeader = header.some((h) => known.has(h));

  let codeIdx = 0;
  let labelIdx = 1;
  let descIdx = 2;
  let startAt = 0;
  const extra: Array<{ idx: number; key: string }> = [];
  if (looksLikeHeader) {
    codeIdx = header.findIndex((h) => CODE_HEADERS.includes(h));
    labelIdx = header.findIndex((h) => LABEL_HEADERS.includes(h));
    descIdx = header.findIndex((h) => DESC_HEADERS.includes(h));
    if (codeIdx < 0) codeIdx = 0;
    if (labelIdx < 0) labelIdx = 1;
    startAt = 1;
    rawHeader.forEach((h, idx) => {
      if (!h || idx === codeIdx || idx === labelIdx || idx === descIdx) return;
      if (known.has(h.toLowerCase())) return;
      const found = columns.find((c) => c.key === pickListColumnKey(h) || c.label.toLowerCase() === h.toLowerCase());
      if (found) {
        extra.push({ idx, key: found.key });
        return;
      }
      const key = pickListColumnKey(h);
      if (!key || PICK_LIST_RESERVED_COLUMNS.includes(key) || columns.length >= MAX_PICK_LIST_COLUMNS) {
        skippedHeadings.push(h);
        return;
      }
      columns.push({ key, label: h });
      extra.push({ idx, key });
    });
  }

  const entries: PickListEntry[] = [];
  for (let i = startAt; i < rows.length; i += 1) {
    const row = rows[i]!;
    const code = String(row[codeIdx] ?? '').trim();
    const label = String(row[labelIdx] ?? '').trim();
    if (!code) continue;
    const entry: PickListEntry = { code, label: label || code };
    const desc = descIdx >= 0 ? String(row[descIdx] ?? '').trim() : '';
    if (desc) entry.description = desc;
    const values: Record<string, string> = {};
    for (const e of extra) {
      const v = String(row[e.idx] ?? '').trim();
      if (v) values[e.key] = v;
    }
    if (Object.keys(values).length > 0) entry.values = values;
    entries.push(entry);
  }
  return { entries, columns, skippedHeadings };
}
