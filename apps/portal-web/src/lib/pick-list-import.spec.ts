// SPDX-License-Identifier: AGPL-3.0-or-later
import { parsePickListMatrix } from './pick-list-import';

describe('parsePickListMatrix', () => {
  it('reads code, label and description as before', () => {
    const r = parsePickListMatrix([['code', 'label', 'description'], ['A', 'Apple', 'Red']]);
    expect(r.entries).toEqual([{ code: 'A', label: 'Apple', description: 'Red' }]);
    expect(r.columns).toEqual([]);
  });
  it('turns other headings into extra columns', () => {
    const r = parsePickListMatrix([['code', 'label', 'Common name', 'Latin'], ['ACRU', 'Red maple', 'Red maple', 'Acer rubrum']]);
    expect(r.columns).toEqual([{ key: 'common_name', label: 'Common name' }, { key: 'latin', label: 'Latin' }]);
    expect(r.entries[0]!.values).toEqual({ common_name: 'Red maple', latin: 'Acer rubrum' });
  });
  it('reuses a column the list already has', () => {
    const r = parsePickListMatrix([['code', 'label', 'common name'], ['A', 'a', 'x']], [{ key: 'common_name', label: 'Common name' }]);
    expect(r.columns).toHaveLength(1);
    expect(r.entries[0]!.values).toEqual({ common_name: 'x' });
  });
  it('treats a headerless sheet positionally with no extra columns', () => {
    const r = parsePickListMatrix([['A', 'Apple', 'Red', 'more']]);
    expect(r.entries[0]).toEqual({ code: 'A', label: 'Apple', description: 'Red' });
    expect(r.columns).toEqual([]);
  });
  it('reports headings it cannot use instead of dropping them silently', () => {
    const r = parsePickListMatrix([['code', 'label', '通称', 'Latin'], ['A', 'a', 'x', 'y']]);
    expect(r.skippedHeadings).toEqual(['通称']);
    expect(r.columns.map((c) => c.key)).toEqual(['latin']);
  });
});
