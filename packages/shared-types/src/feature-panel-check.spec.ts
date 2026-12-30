// SPDX-License-Identifier: AGPL-3.0-or-later
import { panelConfigIssues, suggestPanel } from './feature-panel-check';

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
    expect(s.panel.keyFacts).toEqual([{ field: 'condition' }]);
    expect(s.panel.subtitleTemplate).toBeUndefined();
  });
});
