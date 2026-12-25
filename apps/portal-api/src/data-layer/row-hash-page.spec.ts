// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { answerHashPage, parseHashRequest, planHashFields } from './row-hash-page.js';

const FIELDS = [
  { name: 'name', type: 'string', label: 'Name' },
  { name: 'qty', type: 'number', label: 'Qty' },
  { name: 'whole', type: 'number', label: 'Whole', storage: { numberKind: 'integer' } },
  { name: 'seen', type: 'date', label: 'Seen', storage: { withTime: true } },
  { name: 'day', type: 'date', label: ' ' },
  { name: 'ok', type: 'boolean', label: 'OK' },
  { name: 'tags', type: 'multi_select', label: 'Tags' },
  { name: 'submitted_by', type: 'string', label: 'By' },
  { name: '_created_at', type: 'date', label: 'Created' },
];

const uuid = (s: string): boolean => /^[0-9a-f-]{36}$/i.test(s);

describe('row hash request', () => {
  it('lists the fields in code unit order, leaves out the portal columns, and says which cannot be hashed', () => {
    const list = planHashFields(FIELDS, undefined);
    expect(list.map((f) => f.name)).toEqual(['day', 'name', 'ok', 'qty', 'seen', 'tags', 'whole']);
    expect(list.find((f) => f.name === 'qty')).toMatchObject({ kind: 'double', tag: 0x03 });
    expect(list.find((f) => f.name === 'whole')).toMatchObject({ kind: 'int', tag: 0x02 });
    expect(list.find((f) => f.name === 'seen')).toMatchObject({ kind: 'datetime', tag: 0x05 });
    expect(list.find((f) => f.name === 'day')).toMatchObject({ kind: 'dateonly', tag: 0x06, label: 'day' });
    expect(list.find((f) => f.name === 'ok')).toMatchObject({ kind: null, tag: null });
    expect(list.find((f) => f.name === 'tags')).toMatchObject({ kind: null, tag: null });
  });

  it('takes the kinds the caller asks for when the portal type allows them', () => {
    const list = planHashFields(FIELDS, 'qty:int,name:guid,seen:offsetdatetime,day:datetime');
    expect(list.find((f) => f.name === 'qty')).toMatchObject({ kind: 'int' });
    expect(list.find((f) => f.name === 'name')).toMatchObject({ kind: 'guid', tag: 0x09 });
    expect(list.find((f) => f.name === 'seen')).toMatchObject({ kind: 'offsetdatetime', tag: 0x08 });
    expect(list.find((f) => f.name === 'day')).toMatchObject({ kind: 'datetime' });
  });

  it('says what is wrong with a kind that does not fit, naming the field', () => {
    expect(() => planHashFields(FIELDS, 'name:int')).toThrow(/"name" is a string field.*text, timeonly, guid/);
    expect(() => planHashFields(FIELDS, 'ok:text')).toThrow(/nothing \(not supported\)/);
    expect(() => planHashFields(FIELDS, 'nope:text')).toThrow(/"nope"/);
    expect(() => planHashFields(FIELDS, 'submitted_by:text')).toThrow(/not a field this route hashes/);
    expect(() => planHashFields(FIELDS, 'name:varchar')).toThrow(/"varchar"/);
    expect(() => planHashFields(FIELDS, 'name')).toThrow(BadRequestException);
  });

  it('needs the export grid for a layer with shapes, unless it only asks for the field list', () => {
    const layer = { fields: FIELDS, geometryType: 'point' };
    expect(() => parseHashRequest(layer, {}, uuid)).toThrow(/xmin, ymin and resolution/);
    expect(parseHashRequest(layer, { limit: '0' }, uuid).limit).toBe(0);
    const ok = parseHashRequest(layer, { xmin: '-400', ymin: '-400', resolution: '8.98e-9' }, uuid);
    expect(ok.grid).toEqual({ xmin: -400, ymin: -400, resolution: 8.98e-9 });
    expect(() => parseHashRequest(layer, { xmin: '-400', ymin: '-400', resolution: '0' }, uuid)).toThrow(BadRequestException);
    expect(() => parseHashRequest(layer, { xmin: '-400', resolution: '1' }, uuid)).toThrow(BadRequestException);
    expect(parseHashRequest({ fields: FIELDS, geometryType: null }, {}, uuid).grid).toBeNull();
  });

  it('checks the cursor, the page size and the instant', () => {
    const layer = { fields: FIELDS, geometryType: null };
    expect(() => parseHashRequest(layer, { after: 'nope' }, (s) => s === 'ok')).toThrow(/after/);
    expect(() => parseHashRequest(layer, { limit: '5001' }, uuid)).toThrow(/limit/);
    expect(() => parseHashRequest(layer, { limit: '-1' }, uuid)).toThrow(/limit/);
    expect(() => parseHashRequest(layer, { asOf: 'yesterday' }, uuid)).toThrow(/asOf/);
    const r = parseHashRequest(layer, { after: 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA', asOf: '2026-12-24T00:00:00Z' }, uuid);
    expect(r.after).toBe('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    expect(r.asOf?.toISOString()).toBe('2026-12-24T00:00:00.000Z');
  });

  it('answers with the spec number, the pinned instant, the layer version and the unfit field names', () => {
    const request = parseHashRequest({ fields: FIELDS, geometryType: null }, { kinds: 'qty:int' }, uuid);
    const asOf = new Date('2026-12-24T01:02:03.004Z');
    const a = answerHashPage({
      request,
      hasGeometry: false,
      syncVersion: 7,
      asOf,
      page: {
        rows: [
          { id: 'r1', cells: { qty: ['number', '2.5'] }, wkbHex: null },
          { id: 'r2', cells: { qty: ['number', '2'] }, wkbHex: null },
        ],
        nextCursor: null,
      },
    });
    expect(a).toMatchObject({ hashSpec: 2, syncVersion: 7, asOf: '2026-12-24T01:02:03.004Z', hasGeometry: false, nextCursor: null });
    expect(a.rows[0]).toMatchObject({ id: 'r1', attr: 'unfit', geom: 'none', unfitFields: ['qty'] });
    expect(a.rows[1]!.attr).toMatch(/^[0-9a-f]{64}$/);
    expect(a.rows[1]).not.toHaveProperty('unfitFields');
  });
});
