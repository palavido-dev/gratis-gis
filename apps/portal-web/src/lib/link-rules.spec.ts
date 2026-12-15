// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField, LayerRule } from '@gratis-gis/shared-types';
import { linkSourcesFor, runLinkRules, type LinkSourceLayer } from './link-rules';

const sq = (x: number, y: number, s = 1): GeoJSON.Polygon => ({
  type: 'Polygon',
  coordinates: [[[x, y], [x + s, y], [x + s, y + s], [x, y + s], [x, y]]],
});
const parks: LinkSourceLayer = {
  label: 'Parks',
  title: 'Park Amenities Survey',
  fields: [
    { name: 'gid', type: 'string', label: 'gid' },
    { name: 'park_name', type: 'string', label: 'Park' },
  ] as unknown as FeatureField[],
  features: [
    { type: 'Feature', id: 'p1', geometry: sq(0, 0), properties: { gid: 'p1', park_name: 'Alpha' } },
    { type: 'Feature', id: 'p2', geometry: sq(5, 5), properties: { gid: 'p2', park_name: 'Beta' } },
    { type: 'Feature', id: 'p3', geometry: sq(5.5, 5.5), properties: { gid: 'p3', park_name: 'Gamma' } },
  ],
};
const rule: LayerRule = {
  id: 'link-park',
  kind: 'link',
  field: 'park_gid',
  trigger: 'create',
  expression: '',
  source: 'Parks',
  keyField: 'gid',
  labelField: 'park_name',
  copy: { park_name: 'park_name' },
};
const fields = [
  { name: 'park_gid', type: 'string', label: 'Park' },
  { name: 'park_name', type: 'string', label: 'Park name' },
] as unknown as FeatureField[];
const run = (x: number, y: number, props: Record<string, unknown> = {}, rules = [rule], layers = [parks]) =>
  runLinkRules({ rules, fields, properties: props, geometry: { type: 'Point', coordinates: [x, y] }, layers });

describe('runLinkRules', () => {
  it('fills the key and copied fields when the point is in one parent', () => {
    const r = run(0.5, 0.5);
    expect(r.properties.park_gid).toBe('p1');
    expect(r.properties.park_name).toBe('Alpha');
    expect(r.choices).toEqual([]);
  });

  it('asks when the point is in no parent, with the nearest first', () => {
    const r = run(3, 3);
    expect(r.properties.park_gid).toBeUndefined();
    expect(r.choices).toHaveLength(1);
    expect(r.choices[0]!.reason).toBe('none');
    expect(r.choices[0]!.candidates.length).toBeGreaterThan(0);
  });

  it('asks when the point is in two parents', () => {
    const r = run(5.7, 5.7);
    expect(r.choices[0]!.reason).toBe('several');
    expect(r.choices[0]!.candidates.map((c) => c.key).sort()).toEqual(['p2', 'p3']);
  });

  it('does nothing without rules, a shape, or cached parents', () => {
    expect(run(0.5, 0.5, {}, []).properties.park_gid).toBeUndefined();
    expect(run(0.5, 0.5, {}, [rule], []).choices).toEqual([]);
    expect(
      runLinkRules({ rules: [rule], fields, properties: {}, geometry: null, layers: [parks] }).choices,
    ).toEqual([]);
  });

  it('keeps a parent the person already set', () => {
    expect(run(0.5, 0.5, { park_gid: 'p2' }).properties.park_gid).toBe('p2');
  });

  it('matches the source by the item title when only one layer has it', () => {
    expect(run(0.5, 0.5, {}, [{ ...rule, source: 'park amenities survey' }]).properties.park_gid).toBe('p1');
  });

  it('prefers the exact label when several layers share the item title', () => {
    const amenities: LinkSourceLayer = {
      label: 'Amenities',
      title: parks.title,
      fields: parks.fields,
      features: [{ type: 'Feature', id: 'a1', geometry: { type: 'Point', coordinates: [0.5, 0.5] }, properties: { gid: 'a1', park_name: 'Bench' } }],
    };
    expect(run(0.5, 0.5, {}, [rule], [amenities, parks]).properties.park_gid).toBe('p1');
    // By title alone the name is ambiguous, so the rule is skipped rather than testing against the wrong layer.
    const byTitle = { ...rule, source: parks.title.toLowerCase() };
    expect(run(0.5, 0.5, {}, [byTitle], [amenities, parks]).properties.park_gid).toBeUndefined();
  });
});

describe('two layers sharing a label', () => {
  it('leaves the source out instead of taking the first', () => {
    const layer = (id: string) => ({ label: 'Parks', title: id, fields: [], features: [{ type: 'Feature', properties: {}, geometry: null } as never] });
    expect(linkSourcesFor([{ id: 'l', kind: 'link', field: 'p', source: 'Parks', trigger: 'both', expression: '' } as never], [layer('a'), layer('b')])).toEqual([]);
  });
});
