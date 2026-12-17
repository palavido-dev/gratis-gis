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

// The shape QGIS sends, even on a WFS 2.0.0 connection: the 1.1.0 namespaces, Property/Name, ogc:FeatureId and GML 3.1.1.
// Written from QGIS's WFS provider; not a byte capture.
const NS11 = 'xmlns="http://www.opengis.net/wfs" xmlns:ogc="http://www.opengis.net/ogc" xmlns:gml="http://www.opengis.net/gml" xmlns:gg="https://gratisgis.org/ogc"';
const parse11 = (inner: string, attrs = 'version="1.1.0"') => parseTransaction(parseOgcXml(`<Transaction ${NS11} service="WFS" ${attrs}>${inner}</Transaction>`));

describe('parseTransaction for a WFS 1.1.0 transaction from QGIS', () => {
  it('reads an insert with a GML 3.1.1 point', () => {
    const r = parse11(
      `<Insert><gg:${T}><gg:name>New</gg:name><gg:geometry><gml:Point srsName="urn:ogc:def:crs:EPSG::4326"><gml:pos srsDimension="2">38.5 -79.25</gml:pos></gml:Point></gg:geometry></gg:${T}></Insert>`,
    );
    expect(r.version).toBe('1.1.0');
    const op = r.ops[0]!;
    if (op.kind !== 'insert') throw new Error('x');
    expect(op.props[0]).toMatchObject({ name: 'name', value: 'New' });
    expect(op.props[1]!.geometry!.geojson).toEqual({ type: 'Point', coordinates: [-79.25, 38.5] });
  });
  it('reads GML 3.1.1 lines, polygons and multi geometries', () => {
    const geom = (g: string) => (parse11(`<Insert><gg:${T}><gg:geometry>${g}</gg:geometry></gg:${T}></Insert>`).ops[0] as { props: Array<{ geometry: { geojson: unknown } }> }).props[0]!.geometry.geojson;
    expect(geom(`<gml:LineString srsName="EPSG:4326"><gml:posList srsDimension="2">1 2 3 4</gml:posList></gml:LineString>`)).toEqual({ type: 'LineString', coordinates: [[1, 2], [3, 4]] });
    expect(geom(`<gml:Polygon srsName="EPSG:4326"><gml:exterior><gml:LinearRing><gml:posList srsDimension="2">0 0 4 0 4 4 0 0</gml:posList></gml:LinearRing></gml:exterior></gml:Polygon>`)).toEqual({
      type: 'Polygon',
      coordinates: [[[0, 0], [4, 0], [4, 4], [0, 0]]],
    });
    expect(geom(`<gml:MultiPoint srsName="EPSG:4326"><gml:pointMember><gml:Point><gml:pos>1 2</gml:pos></gml:Point></gml:pointMember><gml:pointMember><gml:Point><gml:pos>3 4</gml:pos></gml:Point></gml:pointMember></gml:MultiPoint>`)).toEqual({
      type: 'MultiPoint',
      coordinates: [[1, 2], [3, 4]],
    });
  });
  it('reads an update with Property/Name and an ogc:FeatureId filter', () => {
    const r = parse11(
      `<Update typeName="gg:${T}"><Property><Name>name</Name><Value>Changed</Value></Property>` +
        `<Property><Name>geometry</Name><Value><gml:Point srsName="EPSG:4326"><gml:pos>1 2</gml:pos></gml:Point></Value></Property>` +
        `<ogc:Filter><ogc:FeatureId fid="${T}.12"/></ogc:Filter></Update>`,
    );
    const op = r.ops[0]!;
    if (op.kind !== 'update') throw new Error('x');
    expect(op.oids).toEqual([12]);
    expect(op.props.map((p) => p.name)).toEqual(['name', 'geometry']);
    expect(op.props[1]!.geometry!.geojson).toEqual({ type: 'Point', coordinates: [1, 2] });
  });
  it('reads a delete of several features and an update that clears a value', () => {
    const d = parse11(`<Delete typeName="gg:${T}"><ogc:Filter><ogc:FeatureId fid="${T}.1"/><ogc:FeatureId fid="${T}.2"/></ogc:Filter></Delete>`).ops[0]!;
    expect(d).toMatchObject({ kind: 'delete', oids: [1, 2] });
    const u = parse11(`<Update typeName="gg:${T}"><Property><Name>note</Name></Property><ogc:Filter><ogc:FeatureId fid="${T}.3"/></ogc:Filter></Update>`).ops[0]!;
    if (u.kind !== 'update') throw new Error('x');
    expect(u.props[0]).toMatchObject({ name: 'note', value: null });
  });
  it('still refuses a filter that is not a feature id, a wrong feature type id, and a version mismatch', () => {
    expect(code(() => parse11(`<Delete typeName="gg:${T}"><ogc:Filter><ogc:PropertyIsEqualTo><ogc:PropertyName>a</ogc:PropertyName><ogc:Literal>b</ogc:Literal></ogc:PropertyIsEqualTo></ogc:Filter></Delete>`))).toBe('OptionNotSupported');
    expect(code(() => parse11(`<Delete typeName="gg:${T}"><ogc:Filter><ogc:FeatureId fid="other.1"/></ogc:Filter></Delete>`))).toBe('InvalidParameterValue');
    expect(code(() => parse11(`<Insert><gg:${T}/></Insert>`, 'version="1.2.0"'))).toBe('VersionNegotiationFailed');
    expect(code(() => parseTransaction(parseOgcXml(`<wfs:Transaction ${NS} service="WFS" version="1.1.0"><wfs:Insert><gg:${T}/></wfs:Insert></wfs:Transaction>`)))).toBe('VersionNegotiationFailed');
  });
  it('is answered in the 1.1.0 shape QGIS reads', () => {
    const xml = buildTransactionResponse({ inserted: [{ handle: null, rid: `${T}.7` }], updated: 1, deleted: 2 }, '1.1.0');
    expect(parseOgcXml(xml).local).toBe('TransactionResponse');
    expect(xml).toContain('xmlns:wfs="http://www.opengis.net/wfs"');
    expect(xml).toContain('<wfs:totalInserted>1</wfs:totalInserted><wfs:totalUpdated>1</wfs:totalUpdated><wfs:totalDeleted>2</wfs:totalDeleted>');
    expect(xml).toContain(`<wfs:InsertResults><wfs:Feature><ogc:FeatureId fid="${T}.7"/></wfs:Feature></wfs:InsertResults>`);
  });
});

// The bodies QGIS 3.44 LTR sent (version 1.0.0, gml:coordinates, every element repeating its own xmlns), as captured on the demo.
const L = 'L0a1b2c3d-1111-4222-8333-444455556666__pts';
const root10 = (inner: string) => `<Transaction xmlns="http://www.opengis.net/wfs" service="WFS" version="1.0.0" xmlns:gg="https://gratisgis.org/ogc" xmlns:gml="http://www.opengis.net/gml">${inner}</Transaction>`;

describe('parseTransaction for the WFS 1.0.0 transactions QGIS 3.44 sends', () => {
  it('reads the insert, with gml:coordinates lon first under a urn:...:4326 name', () => {
    const r = parseTransaction(
      parseOgcXml(
        root10(
          `<Insert><${L} xmlns="https://gratisgis.org/ogc"><name>zz-new</name><n>99</n><geometry><gml:Point srsName="urn:ogc:def:crs:EPSG::4326"><gml:coordinates cs="," ts=" ">-79.5,39.10000000000000142</gml:coordinates></gml:Point></geometry></${L}></Insert>`,
        ),
      ),
    );
    expect(r.version).toBe('1.0.0');
    const op = r.ops[0]!;
    if (op.kind !== 'insert') throw new Error('x');
    expect(op.typeName).toBe(L);
    expect(op.props.map((p) => [p.name, p.value])).toEqual([['name', 'zz-new'], ['n', '99'], ['geometry', null]]);
    expect(op.props[2]!.geometry!.geojson).toEqual({ type: 'Point', coordinates: [-79.5, 39.1] });
  });
  it('reads the attribute update with gg: prefixed property names and a FeatureId filter', () => {
    const op = parseTransaction(
      parseOgcXml(
        root10(
          `<Update typeName="gg:${L}"><Property><Name>gg:name</Name><Value>p3-edited</Value></Property><Filter xmlns="http://www.opengis.net/ogc"><FeatureId fid="${L}.321787"/></Filter></Update>`,
        ),
      ),
    ).ops[0]!;
    if (op.kind !== 'update') throw new Error('x');
    expect(op.oids).toEqual([321787]);
    expect(op.props.map((p) => [p.name, p.value])).toEqual([['name', 'p3-edited']]);
  });
  it('reads the geometry update, with a gml:Point of gml:coordinates', () => {
    const op = parseTransaction(
      parseOgcXml(
        root10(
          `<Update typeName="gg:${L}"><Property><Name>gg:geometry</Name><Value><gml:Point srsName="urn:ogc:def:crs:EPSG::4326"><gml:coordinates cs="," ts=" ">-79.4,39.2</gml:coordinates></gml:Point></Value></Property><Filter xmlns="http://www.opengis.net/ogc"><FeatureId fid="${L}.321788"/></Filter></Update>`,
        ),
      ),
    ).ops[0]!;
    if (op.kind !== 'update') throw new Error('x');
    expect(op.oids).toEqual([321788]);
    expect(op.props[0]!.name).toBe('geometry');
    expect(op.props[0]!.geometry!.geojson).toEqual({ type: 'Point', coordinates: [-79.4, 39.2] });
  });
  it('reads the delete', () => {
    const op = parseTransaction(parseOgcXml(root10(`<Delete typeName="gg:${L}"><Filter xmlns="http://www.opengis.net/ogc"><FeatureId fid="${L}.321789"/></Filter></Delete>`))).ops[0]!;
    expect(op).toMatchObject({ kind: 'delete', oids: [321789] });
  });
  it('is answered with a WFS_TransactionResponse that carries SUCCESS and the new ids', () => {
    const xml = buildTransactionResponse({ inserted: [{ handle: null, rid: `${L}.55` }], updated: 0, deleted: 0 }, '1.0.0');
    expect(parseOgcXml(xml).local).toBe('WFS_TransactionResponse');
    expect(xml).toContain(`<InsertResult><ogc:FeatureId fid="${L}.55"/></InsertResult>`);
    expect(xml).toContain('<TransactionResult><Status><SUCCESS/></Status></TransactionResult>');
    expect(buildTransactionResponse({ inserted: [], updated: 1, deleted: 0 }, '1.0.0')).not.toContain('InsertResult');
  });
});

// The insert QGIS 4.0.2 sent (version 1.1.0, GML 3.1.1 gml:pos, latitude first under a urn:...:4326 name, every element repeating its own xmlns).
// The latitude in the relayed capture was redacted, so 39.1 stands in for it.
describe('parseTransaction for the WFS 1.1.0 insert QGIS 4.0.2 sends', () => {
  it('reads gml:pos as latitude then longitude', () => {
    const r = parseTransaction(
      parseOgcXml(
        `<Transaction xmlns="http://www.opengis.net/wfs" service="WFS" version="1.1.0" xmlns:gg="https://gratisgis.org/ogc" xmlns:gml="http://www.opengis.net/gml">` +
          `<Insert xmlns="http://www.opengis.net/wfs"><${L} xmlns="https://gratisgis.org/ogc"><name>zz-new</name><geometry><gml:Point xmlns:gml="http://www.opengis.net/gml" srsName="urn:ogc:def:crs:EPSG::4326"><gml:pos srsDimension="2">39.1 -79.5</gml:pos></gml:Point></geometry></${L}></Insert></Transaction>`,
      ),
    );
    expect(r.version).toBe('1.1.0');
    const op = r.ops[0]!;
    if (op.kind !== 'insert') throw new Error('x');
    expect(op.props[1]!.geometry!.geojson).toEqual({ type: 'Point', coordinates: [-79.5, 39.1] });
  });
});
