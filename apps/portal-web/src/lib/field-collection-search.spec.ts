// SPDX-License-Identifier: AGPL-3.0-or-later
import { matchesSearch } from './field-collection-search';

const row = {
  title: 'Stormwater Inspections',
  tags: ['Culverts', 'county'],
  description: 'Outfalls checked each spring',
};

describe('matchesSearch', () => {
  it('matches everything for an empty or blank query', () => {
    expect(matchesSearch(row, '')).toBe(true);
    expect(matchesSearch(row, '   ')).toBe(true);
  });
  it('ignores case', () => {
    expect(matchesSearch(row, 'STORMWATER')).toBe(true);
  });
  it('needs every word, in any order', () => {
    expect(matchesSearch(row, 'inspections storm')).toBe(true);
    expect(matchesSearch(row, 'storm bridges')).toBe(false);
  });
  it('searches tags and the description', () => {
    expect(matchesSearch(row, 'culverts')).toBe(true);
    expect(matchesSearch(row, 'outfalls spring')).toBe(true);
  });
  it('copes with a row that has no tags or description', () => {
    expect(matchesSearch({ title: 'Trees' }, 'tre')).toBe(true);
    expect(matchesSearch({ title: 'Trees', description: null }, 'oak')).toBe(false);
  });
});
