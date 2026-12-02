// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  pgRestoreFailure,
  restoreSpaceNeeded,
  dropUnavailableTiger,
  withoutTigerItems,
} from './backup-restore.service.js';

const inherited = (n: string) =>
  `pg_restore: error: could not execute query: ERROR:  cannot drop inherited constraint "observation_p${n}_pkey" of relation "observation_p${n}"\n` +
  `Command was: ALTER TABLE IF EXISTS ONLY public.observation_p${n} DROP CONSTRAINT IF EXISTS observation_p${n}_pkey;\n`;

describe('pgRestoreFailure', () => {
  it('accepts a clean exit', () => {
    expect(pgRestoreFailure(0, '')).toBeNull();
  });

  it('accepts exit 1 when every error is the known partition one', () => {
    const err =
      inherited('202501') +
      inherited('202502') +
      'pg_restore: warning: errors ignored on restore: 2\n';
    expect(pgRestoreFailure(1, err)).toBeNull();
  });

  it('fails when any other error is among them', () => {
    const err =
      inherited('202501') +
      'pg_restore: error: could not execute query: ERROR:  relation "item" does not exist\n' +
      'pg_restore: warning: errors ignored on restore: 2\n';
    expect(pgRestoreFailure(1, err)).toMatch(/relation "item" does not exist/);
  });

  it('fails when the ignored count is more than the errors it could read', () => {
    const err = inherited('202501') + 'pg_restore: warning: errors ignored on restore: 3\n';
    expect(pgRestoreFailure(1, err)).toMatch(/does not match/);
  });

  it('fails on exit 1 with no error lines, and on any other exit code', () => {
    expect(pgRestoreFailure(1, 'pg_restore: fatal\n')).not.toBeNull();
    expect(pgRestoreFailure(2, inherited('202501'))).not.toBeNull();
  });
});

describe('restoreSpaceNeeded', () => {
  it('counts the bucket and the archive with headroom', () => {
    const gb = 1024 ** 3;
    expect(restoreSpaceNeeded(10 * gb, 2 * gb)).toBeGreaterThan(12 * gb);
    expect(restoreSpaceNeeded(0, 0)).toBe(64 * 1024 * 1024);
  });
});

describe('withoutTigerItems', () => {
  it('drops the tiger geocoder items and keeps the rest', () => {
    const toc = [
      '; Archive created at 2026-12-02',
      '1; 3079 1 EXTENSION - postgis_tiger_geocoder',
      '2; 0 0 COMMENT - EXTENSION postgis_tiger_geocoder',
      '3; 2615 2 SCHEMA - tiger postgres',
      '4; 1259 3 TABLE tiger addr postgres',
      '5; 0 4 TABLE DATA tiger_data state postgres',
      '6; 1259 5 TABLE public observation postgres',
      '7; 3079 6 EXTENSION - postgis',
    ].join('\n');
    expect(withoutTigerItems(toc).split('\n')).toEqual([
      '; Archive created at 2026-12-02',
      '6; 1259 5 TABLE public observation postgres',
      '7; 3079 6 EXTENSION - postgis',
    ]);
  });
});

describe('dropUnavailableTiger', () => {
  function fake(installed: boolean, available: boolean) {
    const sql: string[] = [];
    return {
      sql,
      db: {
        query: (q: string) => {
          sql.push(q);
          const yes = q.includes('pg_extension') ? installed : available;
          return Promise.resolve({ rows: yes ? [{}] : [] });
        },
      },
    };
  }

  it('drops it and asks for the filter when installed but not provided', async () => {
    const f = fake(true, false);
    await expect(dropUnavailableTiger(f.db)).resolves.toBe(true);
    expect(f.sql.slice(-2)).toEqual([
      'DROP EXTENSION postgis_tiger_geocoder CASCADE',
      'DROP SCHEMA IF EXISTS tiger, tiger_data CASCADE',
    ]);
  });

  it('leaves it alone and keeps the list whole while the server provides it', async () => {
    const f = fake(true, true);
    await expect(dropUnavailableTiger(f.db)).resolves.toBe(false);
    expect(f.sql.some((q) => q.startsWith('DROP'))).toBe(false);
  });

  it('asks for the filter without dropping when it is not installed here', async () => {
    const f = fake(false, false);
    await expect(dropUnavailableTiger(f.db)).resolves.toBe(true);
    expect(f.sql.some((q) => q.startsWith('DROP'))).toBe(false);
  });
});
