// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';

import {
  parseAggregateQuery,
  parseBin,
  parseVia,
  parseWhere,
  rejectUnknownAggregateParams,
  whereClauses,
  whereFieldNames,
} from './aggregate-params.js';

/**
 * The aggregate endpoint is what a dashboard number is computed from,
 * so the failure mode that matters is not "it errored" but "it
 * answered the wrong question confidently". Every case here pins a
 * refusal that keeps a wrong number off the screen.
 */
describe('parseAggregateQuery', () => {
  it('parses a bare count', () => {
    const p = parseAggregateQuery({ agg: 'count' });
    expect(p.aggs).toEqual([{ op: 'count', as: 'count' }]);
    expect(p.groupBy).toEqual([]);
  });

  it('parses repeated params and comma lists identically', () => {
    const repeated = parseAggregateQuery({
      agg: ['sum:acres', 'max:acres'],
      groupBy: ['county', 'status'],
    });
    const comma = parseAggregateQuery({
      agg: 'sum:acres,max:acres',
      groupBy: 'county,status',
    });
    expect(repeated).toEqual(comma);
    expect(repeated.aggs.map((a) => a.as)).toEqual([
      'sum:acres',
      'max:acres',
    ]);
    expect(repeated.groupBy).toEqual(['county', 'status']);
  });

  it('keys results by the spec so a caller never correlates by position', () => {
    // A widget reads values['sum:acres']; if keys were positional, a
    // reordered request would silently relabel the numbers.
    const p = parseAggregateQuery({ agg: 'avg:depth' });
    expect(p.aggs[0]!.as).toBe('avg:depth');
  });

  it('refuses an unknown aggregate op', () => {
    expect(() => parseAggregateQuery({ agg: 'median:x' })).toThrow(
      BadRequestException,
    );
  });

  it('refuses count with a field, rather than guessing which count', () => {
    // count(field) means "non-null count", a different question. We
    // implement count(*), so answering it would be a wrong answer.
    expect(() => parseAggregateQuery({ agg: 'count:acres' })).toThrow(
      /count does not take a field/,
    );
  });

  it('refuses a value aggregate with no field', () => {
    expect(() => parseAggregateQuery({ agg: 'sum' })).toThrow(
      /needs a field/,
    );
  });

  it('requires at least one aggregate', () => {
    expect(() => parseAggregateQuery({})).toThrow(/At least one agg/);
  });

  it('validates bbox shape and orientation', () => {
    expect(parseAggregateQuery({ agg: 'count', bbox: '-81,38,-79,40' }).bbox).toEqual(
      [-81, 38, -79, 40],
    );
    expect(() =>
      parseAggregateQuery({ agg: 'count', bbox: '1,2,3' }),
    ).toThrow(BadRequestException);
    expect(() =>
      parseAggregateQuery({ agg: 'count', bbox: '0,50,10,40' }),
    ).toThrow(/south is greater/);
  });

  it('parses countValues and wavg for averages (#853)', () => {
    const p = parseAggregateQuery({ agg: ['countValues:price', 'wavg:price:units'] });
    expect(p.aggs).toEqual([
      { op: 'countValues', field: 'price', as: 'countValues:price' },
      { op: 'wavg', field: 'price', weight: 'units', as: 'wavg:price:units' },
    ]);
  });

  it('parses the part-inside ops, one fieldless and two with a field (#862)', () => {
    expect(parseAggregateQuery({ agg: ['areaWhole', 'sumInside:POP', 'avgInside:DENS'] }).aggs).toEqual([
      { op: 'areaWhole', as: 'areaWhole' },
      { op: 'sumInside', field: 'POP', as: 'sumInside:POP' },
      { op: 'avgInside', field: 'DENS', as: 'avgInside:DENS' },
    ]);
    expect(() => parseAggregateQuery({ agg: 'sumInside' })).toThrow(BadRequestException);
    expect(() => parseAggregateQuery({ agg: 'areaWhole:POP' })).toThrow(BadRequestException);
  });

  it('parses countValues with a weight (#853)', () => {
    expect(parseAggregateQuery({ agg: 'countValues:price:units' }).aggs).toEqual([
      { op: 'countValues', field: 'price', weight: 'units', as: 'countValues:price:units' },
    ]);
    expect(() => parseAggregateQuery({ agg: 'countValues:price:' })).toThrow(BadRequestException);
  });

  it('refuses a weight that is not shaped like a field name (#853)', () => {
    for (const agg of ['wavg:price:a b', 'wavg:price:1x', 'countValues:price:a"b']) {
      expect(() => parseAggregateQuery({ agg })).toThrow(/not a field name/);
    }
  });

  it('refuses a wavg without a weight, with too many parts, or countValues without a field', () => {
    for (const agg of ['wavg:price', 'wavg:price:', 'wavg:a:b:c', 'wavg', 'countValues']) {
      expect(() => parseAggregateQuery({ agg })).toThrow(BadRequestException);
    }
  });

  it('parses countDistinct, which needs a field', () => {
    const p = parseAggregateQuery({ agg: 'countDistinct:site_id' });
    expect(p.aggs).toEqual([
      { op: 'countDistinct', field: 'site_id', as: 'countDistinct:site_id' },
    ]);
    expect(() => parseAggregateQuery({ agg: 'countDistinct' })).toThrow(
      /needs a field/,
    );
  });

  it('still refuses count with a field, and says what to use instead', () => {
    // count(field) would mean "count non-null", a third question. The
    // message now names countDistinct because that is what someone
    // reaching for count:field usually wanted.
    expect(() => parseAggregateQuery({ agg: 'count:site_id' })).toThrow(
      /countDistinct/,
    );
  });

  it('validates limit', () => {
    expect(parseAggregateQuery({ agg: 'count', limit: '50' }).limit).toBe(50);
    expect(() =>
      parseAggregateQuery({ agg: 'count', limit: '0' }),
    ).toThrow(BadRequestException);
    expect(() =>
      parseAggregateQuery({ agg: 'count', limit: 'lots' }),
    ).toThrow(BadRequestException);
  });
});

/**
 * `where` is what makes a chart click filter the rest of the page, so
 * a malformed one has to fail loudly. Every case here pins a refusal
 * that stops a filtered dashboard from showing an unfiltered number.
 */
describe('parseWhere', () => {
  // Review 37-4: "Use as filter" sends one id list on _global_id.
  it('accepts an id list on _global_id only, as uuids', () => {
    const a = '11111111-1111-4111-8111-111111111111';
    const b = '22222222-2222-4222-8222-222222222222';
    const ok = parseWhere(
      JSON.stringify({ clauses: [{ field: '_global_id', op: 'in', value: `${a},${b}` }] }),
    );
    expect(ok?.clauses[0]).toEqual({ field: '_global_id', op: 'in', value: `${a},${b}` });
    // The id is not a schema field, so the field checks skip it.
    expect(whereFieldNames(ok)).toEqual([]);
    expect(() =>
      parseWhere(JSON.stringify({ clauses: [{ field: 'city', op: 'in', value: a }] })),
    ).toThrow(/only to _global_id/);
    expect(() =>
      parseWhere(JSON.stringify({ clauses: [{ field: '_global_id', op: 'in', value: "x'); drop" }] })),
    ).toThrow(/feature ids/);
    const many = Array.from({ length: 1001 }, () => a).join(',');
    expect(() =>
      parseWhere(JSON.stringify({ clauses: [{ field: '_global_id', op: 'in', value: many }] })),
    ).toThrow(/1 to 1000/);
  });

  // Review 64-1: a cross-filter selection rides beside the author's
  // filter in `and`, one level deep.
  it('parses a selection carried in and, one level deep', () => {
    const sel = { combinator: 'all', clauses: [{ field: 'county', op: '==', value: 'Marion' }] };
    const f = parseWhere(
      JSON.stringify({
        combinator: 'any',
        clauses: [
          { field: 'status', op: '==', value: 'open' },
          { field: 'status', op: '==', value: 'pending' },
        ],
        and: sel,
      }),
    );
    expect(f?.combinator).toBe('any');
    expect(f?.and).toEqual(sel);
    // Field checks see the selection's fields too.
    expect(whereClauses(f).map((c) => c.field)).toEqual(['status', 'status', 'county']);
    expect(() =>
      parseWhere(JSON.stringify({ ...sel, and: { ...sel, and: sel } })),
    ).toThrow(BadRequestException);
    expect(() =>
      parseWhere(JSON.stringify({ ...sel, and: { combinator: 'all', clauses: [{ field: 'x', op: 'bad', value: '' }] } })),
    ).toThrow(/where\.and\.clauses\[0\]\.op/);
  });

  it('is absent when the parameter is', () => {
    expect(parseWhere(undefined)).toBeUndefined();
    expect(parseWhere('')).toBeUndefined();
  });

  it('parses a single equality and defaults the combinator to all', () => {
    const f = parseWhere(
      JSON.stringify({ clauses: [{ field: 'event_type', op: '==', value: 'Heavy Snow' }] }),
    );
    expect(f).toEqual({
      combinator: 'all',
      clauses: [{ field: 'event_type', op: '==', value: 'Heavy Snow' }],
    });
  });

  it('keeps values that would break a punctuated encoding', () => {
    // The reason the transport is JSON rather than field:op:value.
    // These are real category names and a real timestamp, and every
    // separator character appears inside one of them.
    const f = parseWhere(
      JSON.stringify({
        combinator: 'any',
        clauses: [
          { field: 'event_type', op: '==', value: 'Cold/Wind Chill' },
          { field: 'begin', op: '>=', value: '1' },
          { field: 'note', op: 'contains', value: 'a,b:c' },
        ],
      }),
    );
    expect(f?.clauses[0]!.value).toBe('Cold/Wind Chill');
    expect(f?.clauses[2]!.value).toBe('a,b:c');
    expect(f?.combinator).toBe('any');
  });

  it('drops the value requirement only for the null checks', () => {
    const f = parseWhere(
      JSON.stringify({ clauses: [{ field: 'rating', op: 'is-null' }] }),
    );
    expect(f?.clauses[0]).toEqual({ field: 'rating', op: 'is-null', value: '' });
    expect(() =>
      parseWhere(JSON.stringify({ clauses: [{ field: 'a', op: '==' }] })),
    ).toThrow(BadRequestException);
  });

  it('refuses a non-numeric value for a numeric comparison', () => {
    // Postgres accepts "abc" as the float NaN, which sorts above
    // everything: "> abc" would match nothing and "< abc" would match
    // the whole layer, both silently.
    expect(() =>
      parseWhere(JSON.stringify({ clauses: [{ field: 'len', op: '>', value: 'abc' }] })),
    ).toThrow(/must be a number/);
    expect(
      parseWhere(JSON.stringify({ clauses: [{ field: 'len', op: '>', value: '12.5' }] })),
    ).toBeTruthy();
  });

  it('accepts a calendar day for an ordering comparison, and refuses an impossible one (#852)', () => {
    const f = parseWhere(
      JSON.stringify({ clauses: [{ field: 'opened', op: '>=', value: '2000-01-01' }] }),
    );
    expect(f?.clauses[0]).toEqual({ field: 'opened', op: '>=', value: '2000-01-01' });
    // A timestamp is a day too; the engine compares the day part.
    expect(
      parseWhere(
        JSON.stringify({ clauses: [{ field: 'opened', op: '<', value: '2000-01-01T09:30:00Z' }] }),
      ),
    ).toBeTruthy();
    expect(() =>
      parseWhere(
        JSON.stringify({ clauses: [{ field: 'opened', op: '>', value: '2024-02-30' }] }),
      ),
    ).toThrow(/number or a date/);
    expect(() =>
      parseWhere(JSON.stringify({ clauses: [{ field: 'opened', op: '>', value: 'soon' }] })),
    ).toThrow(BadRequestException);
  });

  it('refuses an unknown operator instead of ignoring the clause', () => {
    expect(() =>
      parseWhere(JSON.stringify({ clauses: [{ field: 'a', op: 'like', value: 'b' }] })),
    ).toThrow(BadRequestException);
  });

  it('refuses an empty clause list rather than guessing', () => {
    // Ambiguous between "match everything" and "I built my filter
    // wrong", and the two differ by the entire dataset.
    expect(() => parseWhere(JSON.stringify({ clauses: [] }))).toThrow(
      /omit where/,
    );
  });

  it('refuses malformed JSON, a non-object, and a repeated parameter', () => {
    expect(() => parseWhere('not json')).toThrow(BadRequestException);
    expect(() => parseWhere('[1,2]')).toThrow(/clauses/);
    expect(() => parseWhere(['{}', '{}'])).toThrow(/once/);
  });

  it('caps the clause count', () => {
    const many = {
      clauses: Array.from({ length: 21 }, (_, i) => ({
        field: `f${i}`,
        op: '==',
        value: 'x',
      })),
    };
    expect(() => parseWhere(JSON.stringify(many))).toThrow(/at most/);
  });

  it('flows through parseAggregateQuery', () => {
    const p = parseAggregateQuery({
      agg: 'count',
      groupBy: 'month',
      where: JSON.stringify({
        clauses: [{ field: 'event_type', op: '==', value: 'Flood' }],
      }),
    });
    expect(p.where?.clauses).toHaveLength(1);
  });
});

/**
 * `via` reads a layer the request never named in its path, so its
 * parsing is the first of two gates; the second is the controller's
 * read check on that parent, which no parser can stand in for.
 */
describe('parseVia', () => {
  const ok = {
    myField: 'well_id',
    parentField: 'well_id',
    parentItemId: 'item-parent',
    parentLayerId: 'wells',
  };

  it('is absent when the parameter is', () => {
    expect(parseVia(undefined)).toBeUndefined();
    expect(parseVia('')).toBeUndefined();
  });

  it('parses the four required fields', () => {
    expect(parseVia(JSON.stringify(ok))).toEqual(ok);
  });

  it('carries the parent scope through', () => {
    const f = parseVia(
      JSON.stringify({
        ...ok,
        parentBbox: '-81,38,-79,40',
        parentWhere: {
          clauses: [{ field: 'status', op: '==', value: 'Active' }],
        },
      }),
    );
    expect(f?.parentBbox).toEqual([-81, 38, -79, 40]);
    expect(f?.parentWhere?.clauses).toHaveLength(1);
  });

  it('refuses a missing or empty required field', () => {
    for (const key of [
      'myField',
      'parentField',
      'parentItemId',
      'parentLayerId',
    ]) {
      const bad = { ...ok, [key]: '' };
      expect(() => parseVia(JSON.stringify(bad))).toThrow(
        new RegExp(key),
      );
      const missing = { ...ok } as Record<string, unknown>;
      delete missing[key];
      expect(() => parseVia(JSON.stringify(missing))).toThrow(
        new RegExp(key),
      );
    }
  });

  it('refuses a nested via rather than walking a chain', () => {
    // A chain is where a hand-edited item turns into an unbounded
    // query, so it is refused by name instead of depth-counted.
    expect(() =>
      parseVia(JSON.stringify({ ...ok, via: { ...ok } })),
    ).toThrow(/one hop/);
  });

  it('refuses malformed JSON, a non-object, and a repeated parameter', () => {
    expect(() => parseVia('not json')).toThrow(BadRequestException);
    expect(() => parseVia('42')).toThrow(/must be a JSON object/);
    expect(() => parseVia(['{}', '{}'])).toThrow(/once/);
  });

  it('refuses a malformed parent bbox', () => {
    expect(() =>
      parseVia(JSON.stringify({ ...ok, parentBbox: '1,2,3' })),
    ).toThrow(/via.parentBbox/);
    expect(() =>
      parseVia(JSON.stringify({ ...ok, parentBbox: '0,50,10,40' })),
    ).toThrow(/south is greater/);
  });

  it('flows through parseAggregateQuery', () => {
    const p = parseAggregateQuery({
      agg: 'count',
      via: JSON.stringify(ok),
    });
    expect(p.via?.parentLayerId).toBe('wells');
  });
});


describe('rejectUnknownAggregateParams', () => {
  it('accepts the declared set', () => {
    expect(() =>
      rejectUnknownAggregateParams(['agg', 'groupBy', 'bbox', 'limit', 'clip']),
    ).not.toThrow();
  });

  it('accepts where and via, which the data-source model implements', () => {
    expect(() =>
      rejectUnknownAggregateParams(['agg', 'where', 'via']),
    ).not.toThrow();
  });

  it('refuses an unimplemented filter by name rather than ignoring it', () => {
    // Ignoring an unsupported filter renders a filtered dashboard
    // showing unfiltered numbers, with nothing on screen to say so.
    expect(() =>
      rejectUnknownAggregateParams(['agg', 'having']),
    ).toThrow(/having/);
  });

  it('names every offender at once', () => {
    expect(() =>
      rejectUnknownAggregateParams(['agg', 'having', 'orderBy']),
    ).toThrow(/having, orderBy/);
  });
});

describe('numeric checks refuse blank values', () => {
  it('refuses an empty comparison value, a null bin edge and an empty bbox', () => {
    expect(() =>
      parseWhere(JSON.stringify({ combinator: 'and', clauses: [{ field: 'ph', op: '<', value: '' }] })),
    ).toThrow(BadRequestException);
    expect(() =>
      parseBin(JSON.stringify({ field: 'ph', mode: 'edges', edges: [null] })),
    ).toThrow(BadRequestException);
    expect(() => parseAggregateQuery({ agg: 'count', bbox: ',,,' })).toThrow(BadRequestException);
  });
});

describe("What's Here measures and area (#796)", () => {
  it('parses area and length as fieldless ops keyed by their name', () => {
    const p = parseAggregateQuery({ agg: 'count,area,length', groupBy: 'class' });
    expect(p.aggs).toEqual([
      { op: 'count', as: 'count' },
      { op: 'area', as: 'area' },
      { op: 'length', as: 'length' },
    ]);
  });

  it('refuses a field on area, which would read as sum of that field', () => {
    expect(() => parseAggregateQuery({ agg: 'area:acres' })).toThrow(/sum:acres/);
    expect(() => parseAggregateQuery({ agg: 'length:feet' })).toThrow(BadRequestException);
  });

  it('takes an area id and refuses a malformed one', () => {
    const id = '0123456789abcdef0123456789abcdef';
    expect(parseAggregateQuery({ agg: 'count', area: id }).areaId).toBe(id);
    expect(parseAggregateQuery({ agg: 'count' }).areaId).toBeUndefined();
    expect(() => parseAggregateQuery({ agg: 'count', area: 'nope' })).toThrow(
      BadRequestException,
    );
  });

  it('lists area among the known parameters', () => {
    expect(() => rejectUnknownAggregateParams(['agg', 'area'])).not.toThrow();
  });
});
