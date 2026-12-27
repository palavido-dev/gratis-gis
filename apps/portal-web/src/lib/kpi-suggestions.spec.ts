import { suggestMeasures } from './kpi-suggestions';

const f = (name: string, type: string, extra: Record<string, unknown> = {}) => ({ name, type, ...extra });

describe('suggestMeasures', () => {
  it('offers a count by pick list and an average and total of a real measure', () => {
    const out = suggestMeasures([
      f('objectid', 'number'),
      f('condition', 'string', { domainType: 'coded-value', label: 'Condition' }),
      f('year_built', 'number'),
      f('length_ft', 'number', { label: 'Length (ft)' }),
      f('deck_area', 'number', { label: 'Deck area' }),
    ]);
    expect(out.map((s) => `${s.kind}:${s.field}`)).toEqual([
      'count-by:condition',
      'avg:length_ft',
      'sum:deck_area',
    ]);
    expect(out[0]!.text).toBe('Count by condition');
  });

  it('skips ids, years and codes as measures', () => {
    expect(
      suggestMeasures([f('id', 'number'), f('year', 'number'), f('zip_code', 'number'), f('_row', 'number'), f('site_id', 'number')]),
    ).toEqual([]);
  });

  it('suggests nothing when the layer has nothing suitable', () => {
    expect(suggestMeasures([f('name', 'string'), f('notes', 'string')])).toEqual([]);
    expect(suggestMeasures([])).toEqual([]);
  });

  it('never offers more than three', () => {
    const many = suggestMeasures([
      f('a', 'string', { domainType: 'coded-value' }),
      f('b', 'string', { domainType: 'coded-value' }),
      f('n1', 'number'),
      f('n2', 'number'),
    ]);
    expect(many.length).toBeLessThanOrEqual(3);
  });
});
