// SPDX-License-Identifier: AGPL-3.0-or-later
import { esriSchema } from '../../featureserver/esri-fields.js';
import { OgcServiceError } from '../ogc-exception.js';
import { parseOgcXml } from '../ogc-xml.js';
import { likePattern, parseFilter, oidOfResourceId } from './wfs-filter.js';

const schema = esriSchema([
  { name: 'name', type: 'string' },
  { name: 'lanes', type: 'number', storage: { numberKind: 'integer' } },
  { name: 'built', type: 'date' },
]);
const LOCAL = 'L0a1b2c3d-1111-4222-8333-444455556666__roads';
const NS = 'xmlns:fes="http://www.opengis.net/fes/2.0" xmlns:gml="http://www.opengis.net/gml/3.2"';
const f = (inner: string) => parseFilter(parseOgcXml(`<fes:Filter ${NS}>${inner}</fes:Filter>`), schema, LOCAL);
const cmp = (op: string, name: string, lit: string) => `<fes:${op}><fes:ValueReference>${name}</fes:ValueReference><fes:Literal>${lit}</fes:Literal></fes:${op}>`;

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof OgcServiceError) return e.code;
    throw e;
  }
  return 'none';
}

describe('parseFilter', () => {
  it('compares a string and a number, typing the literal by the field', () => {
    expect(f(cmp('PropertyIsEqualTo', 'name', 'Main St')).where).toEqual({ t: 'cmp', op: '=', field: { name: 'name' }, value: { kind: 'string', value: 'Main St' } });
    expect(f(cmp('PropertyIsGreaterThanOrEqualTo', 'gg:lanes', '2')).where).toEqual({ t: 'cmp', op: '>=', field: { name: 'lanes' }, value: { kind: 'number', value: 2 } });
    expect(f(cmp('PropertyIsLessThan', 'built', '2020-01-01')).where).toMatchObject({ value: { kind: 'date' } });
  });
  it('joins operands with and, or and not', () => {
    const w = f(`<fes:And>${cmp('PropertyIsEqualTo', 'name', 'a')}<fes:Or>${cmp('PropertyIsEqualTo', 'lanes', '1')}<fes:Not>${cmp('PropertyIsEqualTo', 'lanes', '2')}</fes:Not></fes:Or></fes:And>`).where;
    expect(w).toMatchObject({ t: 'and' });
    expect(JSON.stringify(w)).toContain('"t":"or"');
    expect(JSON.stringify(w)).toContain('"t":"not"');
  });
  it('reads like, null and between', () => {
    expect(f(`<fes:PropertyIsLike wildCard="*" singleChar="?" escapeChar="!"><fes:ValueReference>name</fes:ValueReference><fes:Literal>Ma?n*</fes:Literal></fes:PropertyIsLike>`).where).toMatchObject({ t: 'like', pattern: 'Ma_n%', escape: '\\' });
    expect(f(`<fes:PropertyIsNull><fes:ValueReference>name</fes:ValueReference></fes:PropertyIsNull>`).where).toMatchObject({ t: 'null' });
    expect(f(`<fes:PropertyIsBetween><fes:ValueReference>lanes</fes:ValueReference><fes:LowerBoundary><fes:Literal>1</fes:Literal></fes:LowerBoundary><fes:UpperBoundary><fes:Literal>4</fes:Literal></fes:UpperBoundary></fes:PropertyIsBetween>`).where).toMatchObject({ t: 'between', lo: { value: 1 }, hi: { value: 4 } });
  });
  it('collects resource ids for this layer only, as a union', () => {
    const r = f(`<fes:ResourceId rid="${LOCAL}.5"/><fes:ResourceId rid="gg:${LOCAL}.7"/><fes:ResourceId rid="Lother.9"/>`);
    expect(r.objectIds).toEqual([5, 7]);
    expect(f(`<fes:ResourceId rid="Lother.9"/>`).objectIds).toEqual([]);
  });
  it('turns BBOX and Intersects into one geometry filter, swapping Within and Contains', () => {
    const bbox = f(`<fes:BBOX><gml:Envelope srsName="EPSG:4326"><gml:lowerCorner>-80 38</gml:lowerCorner><gml:upperCorner>-79 39</gml:upperCorner></gml:Envelope></fes:BBOX>`);
    expect(bbox.spatial?.rel).toBe('envelope');
    expect(bbox.spatial?.geometry.wkid).toBe(4326);
    const w = f(`<fes:Within><fes:ValueReference>geom</fes:ValueReference><gml:Point srsName="EPSG:4326"><gml:pos>-79 38</gml:pos></gml:Point></fes:Within>`);
    expect(w.spatial?.rel).toBe('contains');
    const c = f(`<fes:Contains><gml:Point srsName="EPSG:4326"><gml:pos>-79 38</gml:pos></gml:Point></fes:Contains>`);
    expect(c.spatial?.rel).toBe('within');
  });
  it('allows a spatial operator and a comparison together', () => {
    const r = f(`<fes:And>${cmp('PropertyIsEqualTo', 'name', 'a')}<fes:Intersects><gml:Point srsName="EPSG:4326"><gml:pos>-79 38</gml:pos></gml:Point></fes:Intersects></fes:And>`);
    expect(r.spatial).not.toBeNull();
    expect(r.where).toMatchObject({ t: 'cmp' });
  });
  it('refuses what it cannot run, with the right code', () => {
    const pt = `<gml:Point srsName="EPSG:4326"><gml:pos>-79 38</gml:pos></gml:Point>`;
    expect(code(() => f(`<fes:Or>${cmp('PropertyIsEqualTo', 'name', 'a')}<fes:Intersects>${pt}</fes:Intersects></fes:Or>`))).toBe('OptionNotSupported');
    expect(code(() => f(`<fes:Disjoint>${pt}</fes:Disjoint>`))).toBe('OptionNotSupported');
    expect(code(() => f(`<fes:PropertyIsEqualTo><fes:Function name="x"/><fes:Literal>1</fes:Literal></fes:PropertyIsEqualTo>`))).toBe('OptionNotSupported');
    expect(code(() => f(cmp('PropertyIsEqualTo', 'nope', 'x')))).toBe('InvalidParameterValue');
    expect(code(() => f(cmp('PropertyIsEqualTo', 'lanes', 'many')))).toBe('InvalidParameterValue');
    expect(code(() => f(`${cmp('PropertyIsEqualTo', 'name', 'a')}${cmp('PropertyIsEqualTo', 'name', 'b')}`))).toBe('InvalidParameterValue');
    expect(code(() => parseFilter(parseOgcXml('<a/>'), schema, LOCAL))).toBe('InvalidParameterValue');
  });
  it('refuses a filter nested past the limit', () => {
    let inner = cmp('PropertyIsEqualTo', 'name', 'a');
    for (let i = 0; i < 20; i++) inner = `<fes:Not>${inner}</fes:Not>`;
    expect(code(() => f(inner))).toBe('InvalidParameterValue');
  });
  it('refuses what it would answer differently: matchCase false and multi-character wildcards', () => {
    expect(code(() => f(`<fes:PropertyIsEqualTo matchCase="false"><fes:ValueReference>name</fes:ValueReference><fes:Literal>a</fes:Literal></fes:PropertyIsEqualTo>`))).toBe('OptionNotSupported');
    expect(code(() => f(`<fes:PropertyIsLike wildCard="**" singleChar="?" escapeChar="\\"><fes:ValueReference>name</fes:ValueReference><fes:Literal>a**</fes:Literal></fes:PropertyIsLike>`))).toBe('OptionNotSupported');
    expect(code(() => f(`<fes:PropertyIsEqualTo matchCase="true"><fes:ValueReference>name</fes:ValueReference><fes:Literal>a</fes:Literal></fes:PropertyIsEqualTo>`))).toBe('none');
  });
  it('treats an empty filter as everything', () => {
    expect(f('')).toEqual({ where: { t: 'const', value: true }, objectIds: null, spatial: null });
  });
});

describe('helpers', () => {
  it('escapes literal LIKE characters and keeps the FES escape character working', () => {
    expect(likePattern('50%_off', '*', '?', '!').pattern).toBe('50\\%\\_off');
    expect(likePattern('a!*b*', '*', '?', '!').pattern).toBe('a*b%');
    expect(likePattern('a!%b', '*', '?', '!').pattern).toBe('a\\%b');
  });
  it('reads feature ids', () => {
    expect(oidOfResourceId(`${LOCAL}.12`, LOCAL)).toBe(12);
    expect(oidOfResourceId(`gg:${LOCAL}.12`, LOCAL)).toBe(12);
    expect(oidOfResourceId(`${LOCAL}.x`, LOCAL)).toBeNull();
    expect(oidOfResourceId('nodot', LOCAL)).toBeNull();
  });
});
