// SPDX-License-Identifier: AGPL-3.0-or-later
import { BadRequestException } from '@nestjs/common';
import type { MapLayerFilter } from '@gratis-gis/shared-types';

import {
  compileFilter,
  isSslUnsupported,
  normalizeStatementTimeout,
  pgSslOption,
  safeConnectionError,
  testAttempts,
} from './postgis-live.service.js';

describe('compileFilter (#158 Phase 1.5)', () => {
  const allowed = new Set(['acres', 'zoning', 'owner']);

  it('returns null for a filter with no clauses', () => {
    const filter: MapLayerFilter = { combinator: 'all', clauses: [] };
    expect(compileFilter(filter, allowed, 0)).toBeNull();
  });

  it('compiles an equality clause with a parameter placeholder', () => {
    const filter: MapLayerFilter = {
      combinator: 'all',
      clauses: [{ field: 'zoning', op: '==', value: 'R1' }],
    };
    const out = compileFilter(filter, allowed, 0)!;
    expect(out.sql).toBe('("zoning" = $1)');
    expect(out.params).toEqual(['R1']);
  });

  it('compiles a numeric comparison with the right cast', () => {
    const filter: MapLayerFilter = {
      combinator: 'all',
      clauses: [{ field: 'acres', op: '>', value: '5' }],
    };
    const out = compileFilter(filter, allowed, 0)!;
    expect(out.sql).toBe('(("acres")::numeric > $1::numeric)');
    expect(out.params).toEqual([5]);
  });

  it('compares by calendar day when the value is a day', () => {
    const filter: MapLayerFilter = {
      combinator: 'all',
      clauses: [{ field: 'acres', op: '>=', value: '2000-01-01' }],
    };
    const out = compileFilter(filter, allowed, 0)!;
    expect(out.sql).toBe(
      `((CASE WHEN ("acres")::text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN left(("acres")::text, 10) END) >= $1::text)`,
    );
    expect(out.params).toEqual(['2000-01-01']);
  });

  it('keeps a plain number numeric and skips an impossible day', () => {
    const num = compileFilter(
      { combinator: 'all', clauses: [{ field: 'acres', op: '<', value: '2000' }] },
      allowed,
      0,
    )!;
    expect(num.sql).toBe('(("acres")::numeric < $1::numeric)');
    expect(
      compileFilter(
        { combinator: 'all', clauses: [{ field: 'acres', op: '<', value: '2000-02-30' }] },
        allowed,
        0,
      ),
    ).toBeNull();
  });

  it('skips a numeric comparison whose value is NaN', () => {
    const filter: MapLayerFilter = {
      combinator: 'all',
      clauses: [{ field: 'acres', op: '>', value: 'not-a-number' }],
    };
    expect(compileFilter(filter, allowed, 0)).toBeNull();
  });

  it('ANDs multi-clause filters with combinator=all', () => {
    const filter: MapLayerFilter = {
      combinator: 'all',
      clauses: [
        { field: 'acres', op: '>=', value: '5' },
        { field: 'zoning', op: '==', value: 'R1' },
      ],
    };
    const out = compileFilter(filter, allowed, 0)!;
    expect(out.sql).toBe('(("acres")::numeric >= $1::numeric) AND ("zoning" = $2)');
    expect(out.params).toEqual([5, 'R1']);
  });

  it('ORs multi-clause filters with combinator=any', () => {
    const filter: MapLayerFilter = {
      combinator: 'any',
      clauses: [
        { field: 'zoning', op: '==', value: 'R1' },
        { field: 'zoning', op: '==', value: 'R2' },
      ],
    };
    const out = compileFilter(filter, allowed, 0)!;
    expect(out.sql).toBe('("zoning" = $1) OR ("zoning" = $2)');
    expect(out.params).toEqual(['R1', 'R2']);
  });

  it('honors paramOffset so it dovetails with the caller is outer params', () => {
    const filter: MapLayerFilter = {
      combinator: 'all',
      clauses: [{ field: 'zoning', op: '==', value: 'R1' }],
    };
    const out = compileFilter(filter, allowed, 5)!;
    expect(out.sql).toBe('("zoning" = $6)');
  });

  it('throws on a clause that references a column the layer does not expose', () => {
    const filter: MapLayerFilter = {
      combinator: 'all',
      clauses: [{ field: 'snoopy', op: '==', value: 'X' }],
    };
    expect(() => compileFilter(filter, allowed, 0)).toThrow(BadRequestException);
  });

  it('quietly drops a clause with a malformed identifier', () => {
    const filter: MapLayerFilter = {
      combinator: 'all',
      clauses: [{ field: 'drop table parcels --', op: '==', value: 'X' }],
    };
    expect(compileFilter(filter, allowed, 0)).toBeNull();
  });

  it('compiles is-null with no parameters', () => {
    const filter: MapLayerFilter = {
      combinator: 'all',
      clauses: [{ field: 'owner', op: 'is-null', value: '' }],
    };
    const out = compileFilter(filter, allowed, 0)!;
    expect(out.sql).toBe('("owner" IS NULL)');
    expect(out.params).toEqual([]);
  });

  it('compiles contains as ILIKE with % and _ escaped from the value', () => {
    const filter: MapLayerFilter = {
      combinator: 'all',
      clauses: [{ field: 'owner', op: 'contains', value: '50% off_' }],
    };
    const out = compileFilter(filter, allowed, 0)!;
    expect(out.sql).toBe('(("owner")::text ILIKE $1)');
    expect(out.params).toEqual(['%50\\% off\\_%']);
  });

  it('compiles != as <>', () => {
    const filter: MapLayerFilter = {
      combinator: 'all',
      clauses: [{ field: 'zoning', op: '!=', value: 'R1' }],
    };
    const out = compileFilter(filter, allowed, 0)!;
    expect(out.sql).toBe('("zoning" <> $1)');
  });
});

describe('statement timeout and connection errors', () => {
  it('keeps an in-range integer and replaces anything else with the default', () => {
    expect(normalizeStatementTimeout(10_000)).toBe(10_000);
    expect(normalizeStatementTimeout(500)).toBe(10_000);
    expect(normalizeStatementTimeout('10000; select 1')).toBe(10_000);
    expect(normalizeStatementTimeout(undefined)).toBe(10_000);
  });

  it('maps driver codes to fixed sentences', () => {
    expect(
      safeConnectionError({
        code: '28P01',
        message: 'password authentication failed for user "gratisgis"',
      }),
    ).toBe('The database rejected that role or password.');
    expect(safeConnectionError(new Error('connect ECONNREFUSED 172.18.0.2:5432'))).toMatch(
      /^Could not reach a PostGIS database at that host and port/,
    );
  });
});

describe('SSL modes', () => {
  it('maps libpq modes to the driver option, and no mode to plaintext', () => {
    // nosemgrep: problem-based-packs.insecure-transport.js-node.bypass-tls-verification.bypass-tls-verification -- asserts the libpq semantics
    expect(pgSslOption('prefer')).toEqual({ rejectUnauthorized: false });
    // nosemgrep: problem-based-packs.insecure-transport.js-node.bypass-tls-verification.bypass-tls-verification -- asserts the libpq semantics
    expect(pgSslOption('require')).toEqual({ rejectUnauthorized: false });
    expect(pgSslOption('verify-full')).toEqual({ rejectUnauthorized: true });
    expect(pgSslOption('disable')).toBe(false);
    expect(pgSslOption(undefined)).toBe(false);
  });

  it('tells an SSL refusal apart from a bad password', () => {
    // What Neon answers a plaintext connection with.
    expect(
      safeConnectionError({
        code: '28000',
        message: 'connection is insecure (try using `sslmode=require`)',
      }),
    ).toBe('The database only accepts encrypted connections. Set SSL to Prefer or Require.');
    const noSsl = new Error('The server does not support SSL connections');
    expect(isSslUnsupported(noSsl)).toBe(true);
    expect(safeConnectionError(noSsl)).toMatch(/does not accept SSL/);
    expect(safeConnectionError({ code: 'SELF_SIGNED_CERT_IN_CHAIN' })).toMatch(/certificate/);
  });
});

describe('connection error messages', () => {
  it('reads refused, timed out and non-Postgres answers the same', () => {
    const same = safeConnectionError(new Error('connect ECONNREFUSED 10.0.0.1:5432'));
    expect(same).toMatch(/Could not reach a PostGIS database/);
    expect(safeConnectionError({ code: 'ECONNREFUSED' })).toBe(same);
    expect(safeConnectionError({ code: 'ETIMEDOUT' })).toBe(same);
    expect(safeConnectionError({ code: 'CONNECT_TIMEOUT' })).toBe(same);
    expect(safeConnectionError(new Error('Received invalid response: 48'))).toBe(same);
  });

  it('still tells an author about a wrong password or database', () => {
    expect(safeConnectionError({ code: '28P01' })).toMatch(/role or password/);
    expect(safeConnectionError({ code: '3D000' })).toMatch(/database does not exist/);
  });
});

describe('testAttempts', () => {
  it('lets 6 a minute through per person and says how long to wait', () => {
    const now = 1_000_000;
    for (let i = 0; i < 6; i += 1) expect(testAttempts.take('u1', now + i)).toBe(0);
    expect(testAttempts.take('u1', now + 10)).toBeGreaterThan(0);
    expect(testAttempts.take('u2', now + 10)).toBe(0);
    expect(testAttempts.take('u1', now + 61_000)).toBe(0);
  });
});

describe('compileFilter equals-loose and the database encoding', () => {
  const filter = { combinator: 'all', clauses: [{ field: 'name', op: 'equals-loose', value: '\u0141ukasz' }] } as never;
  const allowed = new Set(['name']);

  it('uses the full folding on a UTF8 database', () => {
    const out = compileFilter(filter, allowed, 0, true)!;
    expect(out.sql).toContain('\u0142');
    expect(out.sql).toContain('regexp_replace');
    expect(out.params).toEqual(['lukasz']);
  });

  it('keeps the short list on a database that is not UTF8, with no letter that LATIN1 lacks in the query', () => {
    const out = compileFilter(filter, allowed, 0, false)!;
    expect(out.sql).not.toMatch(/[\u0142\u0151\u0161\u0141\u0150\u0160]/);
    expect(out.sql).not.toContain('regexp_replace');
    expect(out.sql).toContain('translate');
    // Every letter in the query exists in LATIN1.
    for (const ch of out.sql) expect(ch.codePointAt(0)!).toBeLessThanOrEqual(0xff);
    expect(out.params).toEqual(['lukasz']);
  });
});
