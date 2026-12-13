// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import { MAX_REPORT_LAYERS, parseReportRequest, REPORT_LABEL_KEYS } from './report-request.js';

const labels = Object.fromEntries(REPORT_LABEL_KEYS.map((k) => [k, k.toUpperCase()]));
const ITEM = '11111111-2222-4333-8444-555555555555';
const base = () => ({
  areaId: 'a'.repeat(32),
  distanceMeters: 152.4,
  layers: [{ itemId: ITEM, layerKey: 'parcels', title: 'Parcels', breakdownField: 'zoning' }],
  areaUnit: 'acres',
  lengthUnit: 'feet',
  labels,
});

describe('parseReportRequest (#796)', () => {
  it('keeps travel-time bands, with an empty band that has no area', () => {
    const r = parseReportRequest({
      ...base(),
      bands: [{ from: 0, to: 5, areaId: 'b'.repeat(32) }, { from: 5, to: 10 }],
      bandsTotal: { areaId: 'c'.repeat(32), minutes: 10 },
    });
    expect(r.bands).toEqual([{ from: 0, to: 5, areaId: 'b'.repeat(32) }, { from: 5, to: 10 }]);
    expect(r.bandsTotal).toEqual({ areaId: 'c'.repeat(32), minutes: 10 });
  });

  it('refuses bands without a total or with a bad area id', () => {
    expect(() => parseReportRequest({ ...base(), bands: [{ from: 0, to: 5 }, { from: 5, to: 9 }] })).toThrow(BadRequestException);
    expect(() =>
      parseReportRequest({ ...base(), bands: [{ from: 0, to: 5, areaId: 'x' }], bandsTotal: { areaId: 'c'.repeat(32), minutes: 5 } }),
    ).toThrow(BadRequestException);
  });

  it('accepts a full request and fills defaults', () => {
    const r = parseReportRequest(base());
    expect(r.paper).toBe('letter');
    expect(r.locale).toBe('en-US');
    expect(r.picked).toEqual([]);
    expect(r.timeZone).toBe('UTC');
    expect(r.layers[0]).toEqual({ itemId: ITEM, layerKey: 'parcels', title: 'Parcels', breakdownField: 'zoning' });
    expect(r.labels.title).toBe('TITLE');
  });

  it('keeps the author label and number format for a total (#858)', () => {
    const r = parseReportRequest({
      ...base(),
      layers: [
        {
          ...base().layers[0],
          sumFields: ['POP'],
          fields: [{ name: 'POP', label: 'Residents', format: { prefix: 'R$ ', decimals: 2, evil: 1 } }],
        },
      ],
    });
    expect(r.layers[0]!.fields).toEqual([
      { name: 'POP', label: 'Residents', format: { decimals: 2, prefix: 'R$ ' } },
    ]);
  });

  it('keeps the stats and the weight of a field, in a fixed order (#853)', () => {
    const r = parseReportRequest({
      ...base(),
      layers: [
        {
          ...base().layers[0],
          sumFields: ['PRICE'],
          fields: [{ name: 'PRICE', stats: ['max', 'average'], weightBy: 'UNITS' }],
        },
      ],
    });
    expect(r.layers[0]!.fields).toEqual([
      { name: 'PRICE', stats: ['average', 'max'], weightBy: 'UNITS' },
    ]);
  });

  it('refuses an unknown stat or an empty list (#853)', () => {
    for (const stats of [['median'], [], 'average']) {
      expect(() =>
        parseReportRequest({
          ...base(),
          layers: [{ ...base().layers[0], fields: [{ name: 'PRICE', stats }] }],
        }),
      ).toThrow(BadRequestException);
    }
  });

  it('keeps countPart and the amount mark, and refuses another method (#862)', () => {
    const r = parseReportRequest({
      ...base(),
      layers: [
        { ...base().layers[0], countPart: 'inside', fields: [{ name: 'POP', amount: true }] },
      ],
    });
    expect(r.layers[0]!.countPart).toBe('inside');
    expect(r.layers[0]!.fields).toEqual([{ name: 'POP', amount: true }]);
    expect(() =>
      parseReportRequest({ ...base(), layers: [{ ...base().layers[0], countPart: 'half' }] }),
    ).toThrow(BadRequestException);
  });

  it('refuses a bad field setting (#858)', () => {
    for (const fields of [
      [{ name: 'a b' }],
      [{ name: 'POP', format: { decimals: 99 } }],
      'nope',
    ]) {
      expect(() =>
        parseReportRequest({ ...base(), layers: [{ ...base().layers[0], fields }] }),
      ).toThrow(BadRequestException);
    }
  });

  it('keeps a PNG or JPEG map picture and refuses anything else', () => {
    expect(parseReportRequest({ ...base(), mapImage: 'data:image/jpeg;base64,AAAA' }).mapImage).toBeDefined();
    for (const bad of ['data:image/svg+xml;base64,AAAA', 'https://x.test/a.png', 'data:image/png;base64,AA"><script>']) {
      expect(() => parseReportRequest({ ...base(), mapImage: bad })).toThrow(BadRequestException);
    }
  });

  it.each([
    ['a non-object', null],
    ['a bad area id', { ...base(), areaId: 'nope' }],
    ['a negative distance', { ...base(), distanceMeters: -1 }],
    ['no layers', { ...base(), layers: [] }],
    ['too many layers', { ...base(), layers: Array(MAX_REPORT_LAYERS + 1).fill(base().layers[0]) }],
    ['a non-uuid item', { ...base(), layers: [{ ...base().layers[0], itemId: 'x' }] }],
    ['a field with SQL in it', { ...base(), layers: [{ ...base().layers[0], breakdownField: "a'); drop" }] }],
    ['an unknown unit', { ...base(), areaUnit: 'furlongs' }],
    ['an unknown paper', { ...base(), paper: 'legal' }],
    ['a bad locale', { ...base(), locale: '../../etc' }],
    ['an unknown time zone', { ...base(), timeZone: 'Mars/Olympus' }],
    ['a missing label', { ...base(), labels: { ...labels, title: undefined } }],
    ['a non-text picked name', { ...base(), picked: [3] }],
  ])('refuses %s', (_name, body) => {
    expect(() => parseReportRequest(body)).toThrow(BadRequestException);
  });
});
