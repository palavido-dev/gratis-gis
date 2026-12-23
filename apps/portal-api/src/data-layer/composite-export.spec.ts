// SPDX-License-Identifier: AGPL-3.0-or-later
import type { FeatureField, FeatureRecord } from '@gratis-gis/shared-types';
import { compositeExportColumns, formatAddress, formatName, linkedFormQuestions } from './composite-export.js';
import { featuresToCsv } from './csv-export.js';

const fields = [{ name: 'note', label: 'Note', type: 'string' }] as unknown as FeatureField[];

const questions = [
  { id: 'consent', type: 'acknowledge', label: 'Consent', body: 'b' },
  { id: 'who', type: 'name', label: 'Name' },
  { id: 'where', type: 'address', label: 'Address' },
  {
    id: 'grid',
    type: 'matrix-single',
    label: 'Grid',
    rows: [{ id: 'r1', label: 'Row one' }],
    columns: [{ value: 'a', label: 'Alpha' }],
  },
  { id: 'g', type: 'group', children: [{ id: 'inner', type: 'name', label: 'Inner' }] },
  { id: 'reps', type: 'group', repeat: { min: 0 }, children: [{ id: 'skip', type: 'name', label: 'Skip' }] },
  { id: 'note', type: 'name', label: 'Declared already' },
];

function feature(props: Record<string, unknown>): FeatureRecord {
  return { properties: props, geometry: null } as unknown as FeatureRecord;
}

describe('composite answer export columns', () => {
  it('formats a name and an address on one line', () => {
    expect(formatName({ first: 'Jane', middle: 'A.', last: 'Smith' })).toBe('Smith, Jane A.');
    expect(formatName({ first: 'Jane' })).toBe('Jane');
    expect(formatName({})).toBeNull();
    expect(formatAddress({ street1: '1 Main St', city: 'Reston', region: 'VA', postal: '20190' })).toBe(
      '1 Main St, Reston, VA 20190',
    );
    expect(formatAddress(null)).toBeNull();
  });

  it('exports consent, name, address and grid answers that have no declared field', () => {
    const extra = compositeExportColumns(questions, ['note']);
    expect(extra.map((c) => c.header)).toEqual([
      'Consent',
      'Consent (agreed at)',
      'Consent (wording)',
      'Name',
      'Address',
      'Grid / Row one',
      'Inner',
    ]);
    const csv = featuresToCsv(
      [
        feature({
          note: 'x',
          consent: { acknowledged: true, at: '2026-12-23T18:00:00.000Z', body: 'I consent', agreeLabel: 'I agree' },
          who: { first: 'Jane', last: 'Smith' },
          where: { street1: '1 Main St', city: 'Reston' },
          grid: { r1: 'a' },
          inner: { first: 'Kim' },
        }),
        // A record from before the wording was kept: the wording stays empty.
        feature({ note: 'y', consent: { acknowledged: true, at: '2026-12-01T00:00:00.000Z' } }),
      ],
      fields,
      { extraColumns: extra, includeGeometry: false },
    );
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(
      'Note,Consent,Consent (agreed at),Consent (wording),Name,Address,Grid / Row one,Inner',
    );
    expect(lines[1]).toBe(
      'x,true,2026-12-23T18:00:00.000Z,"I consent\n[I agree]","Smith, Jane","1 Main St, Reston",Alpha,Kim',
    );
    expect(lines[2]).toBe('y,true,2026-12-01T00:00:00.000Z,,,,,');
  });

  it('finds the questions of the forms paired to a layer and bound by a collection', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const prisma = {
      item: {
        findMany: async (a: unknown) => {
          const args = a as { where: { type: string } };
          calls.push(args.where);
          if (args.where.type === 'form' && 'data' in args.where) {
            return [{ data: { questions: [{ id: 'a', type: 'name' }] } }];
          }
          if (args.where.type === 'data_collection') {
            return [{ data: { formBindings: { L: { formItemId: 'f2' } } } }];
          }
          return [{ data: { questions: [{ id: 'a', type: 'name' }, { id: 'b', type: 'address' }] } }];
        },
      },
    };
    const qs = await linkedFormQuestions(prisma, 'org', 'item', 'L');
    expect(qs.map((q) => (q as { id: string }).id)).toEqual(['a', 'b']);
  });
});
