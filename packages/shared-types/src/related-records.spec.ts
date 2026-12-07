// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  parentDeleteRuleOf,
  recordNameOf,
  relatedChildLinks,
  relatedLinkOf,
} from './related-records';

const sites = { id: 'sites', label: 'Sites', geometryType: 'point' };
const trees = { id: 'trees', label: 'Trees', geometryType: 'point' };
const visits = {
  id: 'visits',
  label: 'Sampling visits',
  geometryType: null,
  parentLayerId: 'sites',
  parentFkColumn: 'site_id',
};

describe('relatedLinkOf', () => {
  it('reads an explicit link, with the defaults filled in', () => {
    expect(relatedLinkOf([sites, visits], 'visits')).toEqual({
      childLayerId: 'visits',
      parentLayerId: 'sites',
      fkColumn: 'site_id',
      recordName: 'Sampling visits',
      label: 'Sampling visits',
      onParentDelete: 'delete',
      isTable: true,
    });
  });

  it('takes the only spatial layer as the parent of an older key-only table', () => {
    const old = { id: 'old', geometryType: null, parentFkColumn: 'p' };
    expect(relatedLinkOf([sites, old], 'old')?.parentLayerId).toBe('sites');
    // With two spatial layers there is no telling which, so no link.
    expect(relatedLinkOf([sites, trees, old], 'old')).toBeNull();
  });

  it('refuses links that cannot work', () => {
    expect(relatedLinkOf([sites], 'sites')).toBeNull();
    expect(relatedLinkOf([sites, { ...visits, parentFkColumn: 'bad col' }], 'visits')).toBeNull();
    expect(relatedLinkOf([sites, { ...visits, parentLayerId: 'gone' }], 'visits')).toBeNull();
    expect(relatedLinkOf([{ ...visits, parentLayerId: 'visits' }], 'visits')).toBeNull();
  });
});

describe('relatedChildLinks', () => {
  it("lists only this layer's related tables", () => {
    const treeVisits = { ...visits, id: 'tv', parentLayerId: 'trees' };
    expect(relatedChildLinks([sites, trees, visits, treeVisits], 'sites').map((l) => l.childLayerId)).toEqual([
      'visits',
    ]);
  });
});

describe('record name and delete rule', () => {
  it('uses the record name, else the label, never a fixed word', () => {
    expect(recordNameOf({ id: 'x', label: 'Lithic Raw Material' })).toBe('Lithic Raw Material');
    expect(recordNameOf({ id: 'x', label: 'Visits', recordName: ' Sampling visit ' })).toBe('Sampling visit');
    expect(recordNameOf({ id: 'x' })).toBe('x');
  });

  it("defaults to delete (after a warning), and reads 'block' and 'keep'", () => {
    expect(parentDeleteRuleOf({})).toBe('delete');
    expect(parentDeleteRuleOf({ onParentDelete: 'nonsense' })).toBe('delete');
    expect(parentDeleteRuleOf({ onParentDelete: 'block' })).toBe('block');
    expect(parentDeleteRuleOf({ onParentDelete: 'keep' })).toBe('keep');
  });
});

describe('newest first with mixed offsets', () => {
  it('orders date and time values as moments, not text', async () => {
    const { compareRelatedNewestFirst } = await import('./related-records');
    const rows = [
      { properties: { at: '2026-12-06T19:40:00Z', id: 'a' } }, // 14:40 in New York
      { properties: { at: '2026-12-06T15:00:00-05:00', id: 'b' } }, // 15:00 in New York
    ];
    expect(rows.sort(compareRelatedNewestFirst('at')).map((r) => r.properties.id)).toEqual(['b', 'a']);
  });
});
