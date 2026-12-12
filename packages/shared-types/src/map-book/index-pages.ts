// SPDX-License-Identifier: AGPL-3.0-or-later
import type { BackIndex } from './back-index';

/** One printed line of the back index. */
export type IndexLine =
  | { kind: 'section'; text: string }
  | { kind: 'group'; text: string }
  | { kind: 'entry'; label: string; layerName: string | null; pageText: string };

/** One printed index page: its columns, each a list of lines. */
export interface IndexSheet {
  columns: IndexLine[][];
}

export interface IndexPageOptions {
  /** Columns on a page. */
  columns: number;
  /** Lines that fit in one column. */
  linesPerColumn: number;
  /** Print the layer name after each entry (a merged list of several layers). */
  showLayerName: boolean;
}

/**
 * Flow the index into columns and pages, in order (design 7). A section or
 * letter heading never ends a column, so it always has an entry under it.
 * The sections and entries are already sorted by buildBackIndex.
 */
export function paginateIndex(index: BackIndex, opts: IndexPageOptions): IndexSheet[] {
  const perColumn = Math.max(2, Math.floor(opts.linesPerColumn));
  const perPage = Math.max(1, Math.floor(opts.columns));
  const lines: IndexLine[] = [];
  for (const section of index.sections) {
    if (section.groups.length === 0) continue;
    if (section.title) lines.push({ kind: 'section', text: section.title });
    for (const g of section.groups) {
      lines.push({ kind: 'group', text: g.heading });
      for (const e of g.entries) {
        lines.push({
          kind: 'entry',
          label: e.label,
          layerName: opts.showLayerName ? e.layerName : null,
          pageText: e.pageText,
        });
      }
    }
  }
  const columns: IndexLine[][] = [];
  let current: IndexLine[] = [];
  const closeColumn = () => {
    // A heading left at the foot of a column moves to the head of the next.
    const moved: IndexLine[] = [];
    while (current.length > 0 && current[current.length - 1]!.kind !== 'entry') {
      moved.unshift(current.pop()!);
    }
    columns.push(current);
    current = moved;
  };
  for (const line of lines) {
    if (current.length >= perColumn) closeColumn();
    current.push(line);
  }
  if (current.length > 0) columns.push(current);
  const sheets: IndexSheet[] = [];
  for (let i = 0; i < columns.length; i += perPage) {
    sheets.push({ columns: columns.slice(i, i + perPage) });
  }
  return sheets;
}
