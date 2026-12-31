// SPDX-License-Identifier: AGPL-3.0-or-later
import { applyFactFormat, factFormatOf, humanizeFieldName, mapPanelIssues, panelConfigIssues, suggestFactFormat, suggestPanel } from './feature-panel-check';

const ok = { mode: 'panel', panel: { headerPhoto: 'first', subtitleTemplate: '{{a}}', keyFacts: [{ field: 'acres', decimals: 2 }], tabs: [{ id: 't1', label: 'Owner', fields: ['owner'] }], source: { mode: 'typed', text: 'County', asOf: '2026-10' } } };

describe('panelConfigIssues', () => {
  it('accepts a good layout and ignores other popup modes', () => {
    expect(panelConfigIssues(ok)).toEqual([]);
    expect(panelConfigIssues({ mode: 'all', panel: 'junk' })).toEqual([]);
    expect(panelConfigIssues({ mode: 'panel' })).toEqual([]);
    expect(panelConfigIssues({ mode: 'panel', panel: { ...ok.panel, extra: 1 } })).toEqual([]);
  });
  it('limits key facts, tabs, photo choice and decimals', () => {
    const p = (panel: object) => panelConfigIssues({ mode: 'panel', panel: { ...ok.panel, ...panel } });
    expect(p({ keyFacts: [1, 2, 3, 4].map((n) => ({ field: `f${n}` })) })).toEqual(['popup.panel.keyFacts holds at most 3']);
    expect(p({ tabs: [1, 2, 3, 4, 5].map((n) => ({ id: `t${n}`, label: 'x', fields: [] })) })).toEqual(['popup.panel.tabs holds at most 4']);
    expect(p({ headerPhoto: 'latest' })).toHaveLength(1);
    expect(p({ keyFacts: [{ field: 'a', decimals: 21 }] })).toHaveLength(1);
    expect(p({ keyFacts: [{ field: 'a', decimals: -1 }] })).toHaveLength(1);
    expect(p({ keyFacts: [{ field: 'a', decimals: 1.5 }] })).toHaveLength(1);
    expect(p({ keyFacts: [{ field: 'a', decimals: 0 }] })).toEqual([]);
    expect(p({ keyFacts: [{ field: 'a', decimals: 20 }] })).toEqual([]);
  });
  it('rejects wrong shapes and repeated tab ids', () => {
    const p = (panel: unknown) => panelConfigIssues({ mode: 'panel', panel });
    expect(p('x')).toEqual(['popup.panel must be an object']);
    expect(p({ keyFacts: {}, tabs: [] })).toHaveLength(1);
    expect(p({ keyFacts: [], tabs: [{ id: 'a', label: '', fields: [] }, { id: 'a', label: '', fields: [] }] })).toEqual(['popup.panel.tabs[1].id repeats another tab']);
    expect(p({ keyFacts: [{ field: '' }], tabs: [] })).toHaveLength(1);
    expect(p({ keyFacts: [], tabs: [{ id: 'a', label: 'x', fields: [3] }] })).toHaveLength(1);
    expect(p({ keyFacts: [], tabs: [], source: { mode: 'sometimes' } })).toHaveLength(1);
    expect(p({ keyFacts: [], tabs: [], subtitleTemplate: 'x'.repeat(301) })).toHaveLength(1);
  });
});

describe('suggestPanel', () => {
  const f = (name: string, type: 'string' | 'number' | 'date' | 'boolean' = 'string', domain?: unknown) => ({ name, type, label: name, ...(domain ? { domain } : {}) }) as never;
  it('picks a title, a subtitle and up to three facts', () => {
    const s = suggestPanel([f('_created_at', 'date'), f('situs'), f('owner'), f('parcel_id'), f('acres', 'number'), f('assessed', 'number'), f('zoning'), f('year_built', 'number'), f('flood', 'number')]);
    expect(s.titleTemplate).toBe('{{situs}}');
    expect(s.panel.subtitleTemplate).toBe('{{owner}}');
    expect(s.panel.keyFacts.map((k) => k.field)).toEqual(['acres', 'assessed', 'year_built']);
    expect(s.panel.tabs).toEqual([]);
    expect(s.panel.headerPhoto).toBe('first');
  });
  it('never uses system fields or unusable names, and copes with nothing', () => {
    expect(suggestPanel([f('_secret'), f('Street Name')]).titleTemplate).toBe('');
    expect(suggestPanel([])).toEqual({ titleTemplate: '', panel: { headerPhoto: 'first', keyFacts: [], tabs: [] } });
    expect(suggestPanel([f('_name'), f('name')]).titleTemplate).toBe('{{name}}');
  });
  it('uses a pick-list field as a fact', () => {
    const s = suggestPanel([f('name'), f('condition', 'string', { type: 'coded-value', values: [] })]);
    expect(s.panel.keyFacts).toEqual([{ field: 'condition', label: 'Condition' }]);
    expect(s.panel.subtitleTemplate).toBeUndefined();
  });
});

describe('suggested formats, captions and tabs', () => {
  const f = (name: string, type: 'string' | 'number' | 'date' | 'boolean' = 'string', label = name) => ({ name, type, label }) as never;
  it('formats money, percents and years sensibly and gives raw names a readable caption', () => {
    const fields = [f('name'), f('assessed_total', 'number'), f('year_built', 'number'), f('pct_cover', 'number', 'Cover %')];
    // No currency known: money is a plain number with separators, never an assumed symbol.
    expect(suggestPanel(fields, undefined, { sample: { pct_cover: 42 } }).panel.keyFacts).toEqual([
      { field: 'assessed_total', grouping: true, label: 'Assessed total' },
      { field: 'year_built', label: 'Year built' },
      { field: 'pct_cover', suffix: '%' },
    ]);
    expect(suggestPanel(fields, undefined, { currencySymbol: '\u20ac' }).panel.keyFacts[0]).toEqual({ field: 'assessed_total', prefix: '\u20ac', grouping: true, decimals: 0, label: 'Assessed total' });
    // A percent field stored as 0 to 1, or with no sample, is not shown as a percent.
    expect(suggestPanel(fields, undefined, { sample: { pct_cover: 0.25 } }).panel.keyFacts[2]).toEqual({ field: 'pct_cover', grouping: true });
    expect(suggestPanel(fields).panel.keyFacts[2]).toEqual({ field: 'pct_cover', grouping: true });
  });
  it('groups the rest into tabs only when there are many fields', () => {
    const few = suggestPanel([f('name'), ...Array.from({ length: 6 }, (_, i) => f(`a${i}`))]);
    expect(few.panel.tabs).toEqual([]);
    const many = suggestPanel([f('name'), ...Array.from({ length: 20 }, (_, i) => f(`a${i}`))], { overview: 'Ov', details: 'De', more: 'Mo' });
    expect(many.panel.tabs.map((t) => t.label)).toEqual(['Ov', 'De', 'Mo']);
    const all = many.panel.tabs.flatMap((t) => t.fields);
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(20 - many.panel.keyFacts.length - (many.panel.subtitleTemplate ? 1 : 0));
    expect(many.panel.tabs.every((t) => t.fields.length > 0)).toBe(true);
    expect(many.panel.tabs.map((t) => t.id)).toEqual(['tab1', 'tab2', 'tab3']);
  });
  it('maps settings to a preset and back', () => {
    for (const fmt of ['asStored', 'number', 'currency', 'percent', 'short'] as const) {
      expect(factFormatOf(applyFactFormat({ field: 'x', label: 'L', decimals: 3 }, fmt, '$'))).toBe(fmt);
    }
    expect(applyFactFormat({ field: 'x', label: 'L' }, 'number')).toEqual({ field: 'x', label: 'L', grouping: true });
    // Currency by hand assumes no symbol.
    expect(applyFactFormat({ field: 'x' }, 'currency')).toEqual({ field: 'x', grouping: true, decimals: 0 });
    expect(factFormatOf({ field: 'x', decimals: 1, grouping: true })).toBe('custom');
    expect(factFormatOf({ field: 'x', grouping: false })).toBe('asStored');
  });
  it('judges a format by the field name and writes captions', () => {
    expect(suggestFactFormat('year_built')).toBe('asStored');
    expect(suggestFactFormat('parcel_id')).toBe('asStored');
    expect(suggestFactFormat('sale_price')).toBe('number');
    expect(suggestFactFormat('sale_price', { currencySymbol: '$' })).toBe('currency');
    expect(suggestFactFormat('total_length', { currencySymbol: '$' })).toBe('number');
    expect(suggestFactFormat('ratio', { sample: 50 })).toBe('number');
    expect(suggestFactFormat('pct', { sample: 50 })).toBe('percent');
    expect(suggestFactFormat('diameter')).toBe('number');
    expect(humanizeFieldName('assessed_total')).toBe('Assessed total');
    expect(humanizeFieldName('yearBuilt')).toBe('Year built');
  });
  it('finds panel issues across a whole map', () => {
    const map = { layers: [{ popup: { mode: 'all' } }, { popup: { mode: 'panel', panel: { headerPhoto: 'sideways', keyFacts: [], tabs: [] } } }] };
    expect(mapPanelIssues(map)).toEqual(['layers[1].popup.panel.headerPhoto must be first, newest or none']);
    expect(mapPanelIssues({})).toEqual([]);
    expect(mapPanelIssues(null)).toEqual([]);
  });
});
