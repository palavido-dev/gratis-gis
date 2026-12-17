// SPDX-License-Identifier: AGPL-3.0-or-later
import { OgcServiceError } from '../ogc-exception.js';
import { parseOgcXml } from '../ogc-xml.js';
import { buildTransactionResponse, parseTransaction } from './wfs-transaction.js';

const T = 'L0a1b2c3d-1111-4222-8333-444455556666__roads';
const NS =
  'xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:fes="http://www.opengis.net/fes/2.0" xmlns:gml="http://www.opengis.net/gml/3.2" ' +
  'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:gg="https://gratisgis.org/ogc"';

const parse = (inner: string, attrs = '') => parseTransaction(parseOgcXml(`<wfs:Transaction ${NS} service="WFS" version="2.0.0" ${attrs}>${inner}</wfs:Transaction>`));
function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof OgcServiceError) return e.code;
    throw e;
  }
  return 'none';
}

describe('parseTransaction', () => {
  it('reads an insert with text, nil and a geometry', () => {
    const r = parse(
      `<wfs:Insert handle="h1"><gg:${T}><gg:name>Main</gg:name><gg:note xsi:nil="true"/>` +
        `<gg:geometry><gml:LineString srsName="urn:ogc:def:crs:EPSG::4326"><gml:posList>10 20 11 21</gml:posList></gml:LineString></gg:geometry></gg:${T}></wfs:Insert>`,
    );
    expect(r.ops).toHaveLength(1);
    const op = r.ops[0]!;
    expect(op).toMatchObject({ kind: 'insert', handle: 'h1', typeName: T });
    if (op.kind !== 'insert') throw new Error('x');
    expect(op.props.map((p) => [p.name, p.value])).toEqual([['name', 'Main'], ['note', null], ['geometry', null]]);
    // latitude first in the urn form, so 10 20 is y=10 x=20
    expect(op.props[2]!.geometry!.geojson).toEqual({ type: 'LineString', coordinates: [[20, 10], [21, 11]] });
  });
  it('makes one insert per feature', () => {
    const r = parse(`<wfs:Insert><gg:${T}><gg:name>a</gg:name></gg:${T}><gg:${T}><gg:name>b</gg:name></gg:${T}></wfs:Insert>`);
    expect(r.ops.map((o) => o.kind)).toEqual(['insert', 'insert']);
  });
  it('reads an update by ResourceId, with a value, a nil value and a geometry', () => {
    const r = parse(
      `<wfs:Update typeName="gg:${T}" handle="u1"><wfs:Property><wfs:ValueReference>gg:name</wfs:ValueReference><wfs:Value>New</wfs:Value></wfs:Property>` +
        `<wfs:Property><wfs:ValueReference>note</wfs:ValueReference></wfs:Property>` +
        `<wfs:Property><wfs:ValueReference>geometry</wfs:ValueReference><wfs:Value><gml:Point srsName="EPSG:4326"><gml:pos>1 2</gml:pos></gml:Point></wfs:Value></wfs:Property>` +
        `<fes:Filter><fes:ResourceId rid="${T}.5"/><fes:ResourceId rid="gg:${T}.6"/></fes:Filter></wfs:Update>`,
    );
    const op = r.ops[0]!;
    if (op.kind !== 'update') throw new Error('x');
    expect(op.oids).toEqual([5, 6]);
    expect(op.props.map((p) => [p.name, p.value])).toEqual([['name', 'New'], ['note', null], ['geometry', null]]);
    expect(op.props[2]!.geometry!.geojson).toEqual({ type: 'Point', coordinates: [1, 2] });
  });
  it('reads a delete by ResourceId', () => {
    const op = parse(`<wfs:Delete typeName="gg:${T}"><fes:Filter><fes:ResourceId rid="${T}.9"/></fes:Filter></wfs:Delete>`).ops[0]!;
    expect(op).toMatchObject({ kind: 'delete', oids: [9] });
  });
  it('refuses a filter that is not ResourceId only, so there is no bulk edit', () => {
    const cmp = `<fes:Filter><fes:PropertyIsEqualTo><fes:ValueReference>name</fes:ValueReference><fes:Literal>a</fes:Literal></fes:PropertyIsEqualTo></fes:Filter>`;
    expect(code(() => parse(`<wfs:Delete typeName="gg:${T}">${cmp}</wfs:Delete>`))).toBe('OptionNotSupported');
    expect(code(() => parse(`<wfs:Update typeName="gg:${T}"><wfs:Property><wfs:ValueReference>name</wfs:ValueReference><wfs:Value>x</wfs:Value></wfs:Property>${cmp}</wfs:Update>`))).toBe('OptionNotSupported');
    expect(code(() => parse(`<wfs:Delete typeName="gg:${T}"/>`))).toBe('MissingParameterValue');
    expect(code(() => parse(`<wfs:Delete typeName="gg:${T}"><fes:Filter/></wfs:Delete>`))).toBe('OptionNotSupported');
  });
  it('refuses a ResourceId of another type', () => {
    expect(code(() => parse(`<wfs:Delete typeName="gg:${T}"><fes:Filter><fes:ResourceId rid="other.1"/></fes:Filter></wfs:Delete>`))).toBe('InvalidParameterValue');
  });
  it('refuses Replace, Native, locks, other formats, unknown actions and an empty transaction', () => {
    expect(code(() => parse(`<wfs:Replace/>`))).toBe('OptionNotSupported');
    expect(code(() => parse(`<wfs:Native vendorId="x" safeToIgnore="true"/>`))).toBe('OptionNotSupported');
    expect(code(() => parse(`<wfs:Delete typeName="gg:${T}"><fes:Filter><fes:ResourceId rid="${T}.1"/></fes:Filter></wfs:Delete>`, 'lockId="L1"'))).toBe('OptionNotSupported');
    expect(code(() => parse(`<wfs:Insert inputFormat="application/json"><gg:${T}/></wfs:Insert>`))).toBe('InvalidParameterValue');
    expect(code(() => parse(`<wfs:Wipe/>`))).toBe('OperationParsingFailed');
    expect(code(() => parse(``))).toBe('MissingParameterValue');
    expect(code(() => parse(`<wfs:Insert/>`))).toBe('InvalidParameterValue');
  });
  it('refuses a repeated property, an update with no property, and a property that holds other elements', () => {
    expect(code(() => parse(`<wfs:Insert><gg:${T}><gg:name>a</gg:name><gg:name>b</gg:name></gg:${T}></wfs:Insert>`))).toBe('InvalidParameterValue');
    expect(code(() => parse(`<wfs:Update typeName="gg:${T}"><fes:Filter><fes:ResourceId rid="${T}.1"/></fes:Filter></wfs:Update>`))).toBe('MissingParameterValue');
    expect(code(() => parse(`<wfs:Insert><gg:${T}><gg:name><b>x</b></gg:name></gg:${T}></wfs:Insert>`))).toBe('InvalidParameterValue');
  });
});

describe('buildTransactionResponse', () => {
  it('summarises the counts and returns the new ids with their handles', () => {
    const xml = buildTransactionResponse({ inserted: [{ handle: 'h&1', rid: `${T}.7` }, { handle: null, rid: `${T}.8` }], updated: 2, deleted: 1 });
    expect(parseOgcXml(xml).local).toBe('TransactionResponse');
    expect(xml).toContain('<wfs:totalInserted>2</wfs:totalInserted><wfs:totalUpdated>2</wfs:totalUpdated>');
    expect(xml).toContain('<wfs:totalDeleted>1</wfs:totalDeleted>');
    expect(xml).toContain(`<wfs:Feature handle="h&amp;1"><fes:ResourceId rid="${T}.7"/></wfs:Feature>`);
    expect(xml).toContain(`<wfs:Feature><fes:ResourceId rid="${T}.8"/></wfs:Feature>`);
  });
  it('has no InsertResults when nothing was inserted', () => {
    expect(buildTransactionResponse({ inserted: [], updated: 0, deleted: 3 })).not.toContain('InsertResults');
  });
});
