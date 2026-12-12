// SPDX-License-Identifier: AGPL-3.0-or-later
import type { BackIndex } from './back-index';
import { paginateIndex } from './index-pages';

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
