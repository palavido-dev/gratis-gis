// SPDX-License-Identifier: AGPL-3.0-or-later
import type { BackIndex } from './back-index';
import { paginateIndex, wrapPageText } from './index-pages';

function entries(prefix: string, n: number) {
  return Array.from({ length: n }, (_, i) => ({
    label: `${prefix}-${i + 1}`,
    layerName: 'Sampling Points',
    pages: [i + 1],
    pageText: String(i + 1),
  }));
}

const flat = (n: number): BackIndex => ({
  sections: [{ groups: [{ heading: 'M', entries: entries('MP', n) }] }],
  listed: n,
  outside: 0,
  total: n,
});

describe('paginateIndex', () => {
  it('fills columns in order and starts a new page after the last column', () => {
    // 1 heading + 9 entries = 10 lines; 4 lines a column, 2 columns a page.
    const sheets = paginateIndex(flat(9), { columns: 2, linesPerColumn: 4, showLayerName: false });
    expect(sheets).toHaveLength(2);
    expect(sheets[0]!.columns.map((c) => c.length)).toEqual([4, 4]);
    expect(sheets[1]!.columns.map((c) => c.length)).toEqual([2]);
  });

  it('never leaves a heading at the foot of a column', () => {
    const idx: BackIndex = {
      sections: [
        {
          groups: [
            { heading: 'A', entries: entries('A', 2) },
            { heading: 'B', entries: entries('B', 2) },
          ],
        },
      ],
      listed: 4,
      outside: 0,
      total: 4,
    };
    // Lines: A, A1, A2, B, B1, B2. With 4 a column the "B" heading would end column one.
    const sheets = paginateIndex(idx, { columns: 3, linesPerColumn: 4, showLayerName: false });
    const cols = sheets.flatMap((s) => s.columns);
    for (const c of cols) expect(c[c.length - 1]!.kind).toBe('entry');
    expect(cols[1]![0]).toEqual({ kind: 'group', text: 'B' });
  });

  it('names the section and the layer only when asked', () => {
    const idx: BackIndex = {
      sections: [{ title: 'Wells', groups: [{ heading: 'W', entries: entries('W', 1) }] }],
      listed: 1,
      outside: 0,
      total: 1,
    };
    const withName = paginateIndex(idx, { columns: 3, linesPerColumn: 10, showLayerName: true });
    expect(withName[0]!.columns[0]![0]).toEqual({ kind: 'section', text: 'Wells' });
    expect(withName[0]!.columns[0]![2]).toMatchObject({
      kind: 'entry',
      layerName: 'Sampling Points',
    });
    const without = paginateIndex(idx, { columns: 3, linesPerColumn: 10, showLayerName: false });
    expect(without[0]!.columns[0]![2]).toMatchObject({ layerName: null });
  });

  it('makes no pages for an empty index', () => {
    const empty: BackIndex = { sections: [], listed: 0, outside: 0, total: 0 };
    expect(paginateIndex(empty, { columns: 3, linesPerColumn: 10, showLayerName: false })).toEqual(
      [],
    );
  });
});

describe('wrapPageText', () => {
  it('keeps a short list on one row and breaks a long one at its commas', () => {
    expect(wrapPageText('1, 3, 5', 20)).toEqual(['1, 3, 5']);
    expect(wrapPageText('1, 3, 5, 7, 9, 11, 13', 10)).toEqual(['1, 3, 5, 7,', '9, 11, 13']);
    expect(wrapPageText('1, 3, 5', 0)).toEqual(['1, 3, 5']);
  });
});

describe('paginateIndex with long page lists', () => {
  const long: BackIndex = {
    sections: [
      {
        groups: [
          {
            heading: 'B',
            entries: [
              {
                label: 'Bench',
                layerName: 'Benches',
                pages: [1, 3, 5, 7, 9, 11, 13, 15],
                pageText: '1, 3, 5, 7, 9, 11, 13, 15',
              },
              { label: 'Bin', layerName: 'Benches', pages: [2], pageText: '2' },
            ],
          },
        ],
      },
    ],
    listed: 2,
    outside: 0,
    total: 2,
  };

  it('puts the rest of a long list on rows under the entry', () => {
    const [sheet] = paginateIndex(long, {
      columns: 1,
      linesPerColumn: 10,
      showLayerName: false,
      pageTextChars: 6,
    });
    const kinds = sheet!.columns[0]!.map((l) => l.kind);
    expect(kinds).toEqual(['group', 'entry', 'more', 'more', 'more', 'entry']);
  });

  it('counts the extra rows in the column and keeps an entry with its rows', () => {
    const sheets = paginateIndex(long, {
      columns: 1,
      linesPerColumn: 5,
      showLayerName: false,
      pageTextChars: 6,
    });
    // heading + entry + 3 rows = 5 lines fills the first sheet; the next entry starts the next.
    expect(sheets).toHaveLength(2);
    expect(sheets[0]!.columns[0]!).toHaveLength(5);
    expect(sheets[1]!.columns[0]!.map((l) => l.kind)).toEqual(['entry']);
  });

  it('runs the rows of an entry longer than a column on into the next column', () => {
    const many: BackIndex = {
      sections: [
        {
          groups: [
            {
              heading: 'B',
              entries: [
                {
                  label: 'Bench',
                  layerName: 'Benches',
                  pages: Array.from({ length: 20 }, (_, i) => i * 2 + 1),
                  pageText: Array.from({ length: 20 }, (_, i) => i * 2 + 1).join(', '),
                },
              ],
            },
          ],
        },
      ],
      listed: 1,
      outside: 0,
      total: 1,
    };
    const sheets = paginateIndex(many, {
      columns: 1,
      linesPerColumn: 3,
      showLayerName: false,
      pageTextChars: 8,
    });
    const lines = sheets.flatMap((sh) => sh.columns.flat());
    // Nothing is dropped, and no column is longer than it may be.
    expect(lines.filter((l) => l.kind === 'entry')).toHaveLength(1);
    expect(lines.filter((l) => l.kind === 'more').length).toBeGreaterThan(3);
    // Each later column names the entry again.
    expect(lines.filter((l) => l.kind === 'continued').map((l) => (l as { text: string }).text)).not.toHaveLength(0);
    for (const l of lines.filter((x) => x.kind === 'continued')) {
      expect((l as { text: string }).text).toBe('Bench (continued)');
    }
    for (const sh of sheets) for (const col of sh.columns) expect(col.length).toBeLessThanOrEqual(3);
    // Every page number is still printed.
    const text = lines
      .map((l) => (l.kind === 'entry' ? l.pageText : l.kind === 'more' ? l.text : ''))
      .join(' ');
    // Compare whole numbers, so 1 is not found inside 11.
    const printed = text.split(/[ ,]+/).filter((w) => /^\d+$/.test(w)).map(Number);
    expect(printed).toEqual(Array.from({ length: 20 }, (_, i) => i * 2 + 1));
  });
});
