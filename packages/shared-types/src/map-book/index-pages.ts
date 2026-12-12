// SPDX-License-Identifier: AGPL-3.0-or-later
import type { BackIndex } from './back-index';

/** One printed line of the back index. */
export type IndexLine =
  | { kind: 'section'; text: string }
  | { kind: 'group'; text: string }
  | { kind: 'entry'; label: string; layerName: string | null; pageText: string }
  /** The rest of a long page list, printed on its own row under the entry. */
  | { kind: 'more'; text: string }
  /** Repeated at the head of a column where a long entry carries on, such as "Bench (continued)". */
  | { kind: 'continued'; text: string };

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
  /**
   * Most characters of a page list on one row. A longer list goes on as many
   * extra rows as it needs, each a line of the column. No limit when left out.
   */
  pageTextChars?: number;
  /** The head line of a column where one long entry carries on. Defaults to "Name (continued)". */
  continuedText?: (label: string) => string;
}

/** Split a page list at its commas into rows of at most `max` characters. */
export function wrapPageText(text: string, max: number): string[] {
  if (!(max > 0) || text.length <= max) return [text];
  const rows: string[] = [];
  let row = '';
  for (const part of text.split(', ')) {
    const next = row === '' ? part : `${row}, ${part}`;
    if (row !== '' && next.length > max) {
      rows.push(`${row},`);
      row = part;
    } else row = next;
  }
  if (row !== '') rows.push(row);
  return rows;
}

/**
 * Flow the index into columns and pages, in order (design 7). A section or
 * letter heading never ends a column, so it always has an entry under it.
 * The sections and entries are already sorted by buildBackIndex.
 */
export function paginateIndex(index: BackIndex, opts: IndexPageOptions): IndexSheet[] {
  const perColumn = Math.max(2, Math.floor(opts.linesPerColumn));
  const perPage = Math.max(1, Math.floor(opts.columns));
  // A block is lines that stay together in one column: an entry and the rows of its page list.
  const blocks: IndexLine[][] = [];
  for (const section of index.sections) {
    if (section.groups.length === 0) continue;
    if (section.title) blocks.push([{ kind: 'section', text: section.title }]);
    for (const g of section.groups) {
      blocks.push([{ kind: 'group', text: g.heading }]);
      for (const e of g.entries) {
        const rows = wrapPageText(e.pageText, opts.pageTextChars ?? 0);
        blocks.push([
          {
            kind: 'entry',
            label: e.label,
            layerName: opts.showLayerName ? e.layerName : null,
            pageText: rows[0]!,
          },
          ...rows.slice(1).map((text): IndexLine => ({ kind: 'more', text })),
        ]);
      }
    }
  }
  const columns: IndexLine[][] = [];
  let current: IndexLine[] = [];
  const closeColumn = () => {
    // A heading left at the foot of a column moves to the head of the next.
    const moved: IndexLine[] = [];
    while (
      current.length > 0 &&
      (current[current.length - 1]!.kind === 'section' ||
        current[current.length - 1]!.kind === 'group')
    ) {
      moved.unshift(current.pop()!);
    }
    columns.push(current);
    current = moved;
  };
  for (const block of blocks) {
    if (block.length > perColumn) {
      // An entry whose rows are longer than a whole column cannot be kept together:
      // its rows run on from one column to the next.
      const head = block[0]!;
      const name = head.kind === 'entry' ? head.label : '';
      for (const line of block) {
        if (current.length >= perColumn) {
          closeColumn();
          if (name !== '' && line.kind === 'more') {
            current.push({
              kind: 'continued',
              text: opts.continuedText ? opts.continuedText(name) : `${name} (continued)`,
            });
          }
        }
        current.push(line);
      }
      continue;
    }
    if (current.length > 0 && current.length + block.length > perColumn) closeColumn();
    current.push(...block);
  }
  if (current.length > 0) columns.push(current);
  const sheets: IndexSheet[] = [];
  for (let i = 0; i < columns.length; i += perPage) {
    sheets.push({ columns: columns.slice(i, i + perPage) });
  }
  return sheets;
}
