// SPDX-License-Identifier: AGPL-3.0-or-later
import { esriSchema } from './esri-fields.js';
import { parseEsriQuery } from './esri-query-params.js';
import { parseEsriWhere } from './esri-where.js';

/**
 * The exact where clauses the ArcGIS Pro add-in sends when it proves that a definition query shows the same rows in GratisGIS as in SDE
 * (clients/arcgis-pro, DefinitionQueryTranslator and PortalQuerySide). Every field name is double quoted, so a field called DATE or IN is not
 * read as a word of the language, and an empty query is 1=1.
 */
describe('where clauses sent by the Pro add-in', () => {
  it('reads the match-everything clause', () => {
    expect(parseEsriWhere('1=1')).toMatchObject({ t: 'const', value: true });
  });

  it('reads quoted field names, comparisons with numbers and joins', () => {
    expect(parseEsriWhere('"AGE" > 3')).toMatchObject({ t: 'cmp', op: '>', field: { name: 'AGE' }, value: { kind: 'number', value: 3 } });
    expect(parseEsriWhere('"AGE" >= 3 AND "WIDTH" < 2.5')).toMatchObject({ t: 'and' });
    expect(parseEsriWhere('"AGE" <> 3 OR "WIDTH" <= -1')).toMatchObject({ t: 'or' });
    expect(parseEsriWhere('"AGE" IS NOT NULL')).toMatchObject({ t: 'null', negated: true, field: { name: 'AGE' } });
  });

  it('reads fields named like words of the language', () => {
    expect(parseEsriWhere('"DATE" = 5')).toMatchObject({ t: 'cmp', field: { name: 'DATE' } });
    expect(parseEsriWhere('"IN" > 1 AND "NOT" < 9 AND "AND" IS NULL')).toMatchObject({ t: 'and' });
    expect(parseEsriWhere('"OR" IS NOT NULL OR "LIKE" = 2')).toMatchObject({ t: 'or' });
  });
});

describe('query parameters sent by the Pro add-in proof', () => {
  it('reads the ids-only query with GlobalID, paging and order', () => {
    const schema = esriSchema([{ name: 'AGE', type: 'number' }]);
    const q = parseEsriQuery(
      { f: 'json', where: '"AGE" > 3', outFields: 'GlobalID', returnGeometry: 'false', orderByFields: 'GlobalID ASC', resultOffset: '2000', resultRecordCount: '2000' },
      schema,
      false,
    );
    expect(q.outFields.map((f) => f.name)).toEqual(['GlobalID']);
    expect(q.orderBy[0]).toMatchObject({ desc: false });
    expect(q.offset).toBe(2000);
    expect(parseEsriQuery({ f: 'json', where: '1=1', returnCountOnly: 'true' }, schema, false).countOnly).toBe(true);
  });
});
