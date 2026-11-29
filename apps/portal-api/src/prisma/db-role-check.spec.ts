// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  dbRoleProblems,
  readDbRoleFacts,
  systemDatabaseUrl,
  assertDbRole,
  type DbRoleFacts,
} from './db-role-check';

const facts = (over: Partial<DbRoleFacts> = {}): DbRoleFacts => ({
  role: 'r',
  superuser: false,
  bypassRls: false,
  ownedTables: 0,
  memberOfSuperuser: false,
  memberOfBypassRls: false,
  ...over,
});

describe('dbRoleProblems', () => {
  it('accepts a plain app login', () => {
    expect(dbRoleProblems('app', facts())).toEqual([]);
  });

  it('accepts a system login that bypasses row-level security', () => {
    expect(dbRoleProblems('system', facts({ bypassRls: true }))).toEqual([]);
  });

  it('refuses an app login that owns tables', () => {
    expect(dbRoleProblems('app', facts({ ownedTables: 42 }))).toEqual([
      expect.stringMatching(/42 table/),
    ]);
  });

  it('refuses a superuser for either kind', () => {
    expect(dbRoleProblems('app', facts({ superuser: true }))).toHaveLength(1);
    expect(dbRoleProblems('system', facts({ superuser: true, bypassRls: true }))).toHaveLength(1);
  });

  it('refuses an app login with BYPASSRLS', () => {
    expect(dbRoleProblems('app', facts({ bypassRls: true }))).toEqual([
      expect.stringMatching(/BYPASSRLS/),
    ]);
  });

  it('refuses a system login without BYPASSRLS', () => {
    expect(dbRoleProblems('system', facts())).toEqual([expect.stringMatching(/lacks BYPASSRLS/)]);
  });

  it('refuses a login that is a member of the owner role (owned tables through membership)', () => {
    expect(dbRoleProblems('app', facts({ ownedTables: 30 }))).toEqual([
      expect.stringMatching(/member of the role that owns/),
    ]);
    expect(dbRoleProblems('system', facts({ bypassRls: true, ownedTables: 30 }))).toHaveLength(1);
  });

  it('refuses a member of a superuser role, for either kind', () => {
    expect(dbRoleProblems('app', facts({ memberOfSuperuser: true }))).toEqual([
      expect.stringMatching(/member of a superuser role/),
    ]);
    expect(
      dbRoleProblems('system', facts({ bypassRls: true, memberOfSuperuser: true })),
    ).toHaveLength(1);
  });

  it('refuses an app login that is a member of a BYPASSRLS role, but not a system login', () => {
    expect(dbRoleProblems('app', facts({ memberOfBypassRls: true }))).toHaveLength(1);
    expect(dbRoleProblems('system', facts({ bypassRls: true, memberOfBypassRls: true }))).toEqual(
      [],
    );
  });

  it('lists every problem at once', () => {
    expect(
      dbRoleProblems('app', facts({ superuser: true, bypassRls: true, ownedTables: 1 })),
    ).toHaveLength(3);
  });
});

describe('assertDbRole', () => {
  const db = (row: Record<string, unknown> | undefined) => ({
    query: async () => ({ rows: row ? [row] : [] }),
  });

  it('names the variable and the fix when the app login is the owner', async () => {
    const owner = db({ role: 'gratisgis', superuser: true, bypass_rls: true, owned_tables: 90 });
    await expect(assertDbRole('app', owner)).rejects.toThrow(
      /DATABASE_URL connects as "gratisgis".*create-db-roles\.sh/s,
    );
  });

  it('passes a clean app login and returns what it read', async () => {
    const ok = db({ role: 'gratisgis_app', superuser: false, bypass_rls: false, owned_tables: 0 });
    await expect(assertDbRole('app', ok)).resolves.toMatchObject({ role: 'gratisgis_app' });
  });

  it('throws when the server returns no role row', async () => {
    await expect(readDbRoleFacts(db(undefined))).rejects.toThrow(/Could not read/);
  });
});

describe('systemDatabaseUrl', () => {
  it('multi mode requires SYSTEM_DATABASE_URL and never falls back', () => {
    expect(() => systemDatabaseUrl(true, { DATABASE_URL: 'postgresql://app@h/db' })).toThrow(
      /SYSTEM_DATABASE_URL must be set/,
    );
    expect(
      systemDatabaseUrl(true, {
        DATABASE_URL: 'postgresql://app@h/db',
        SYSTEM_DATABASE_URL: 'postgresql://sys@h/db',
      }),
    ).toBe('postgresql://sys@h/db');
  });

  it('single mode uses DATABASE_URL when no system URL is set', () => {
    expect(systemDatabaseUrl(false, { DATABASE_URL: 'postgresql://o@h/db' })).toBe(
      'postgresql://o@h/db',
    );
  });

  it('single mode fails when nothing is set', () => {
    expect(() => systemDatabaseUrl(false, {})).toThrow(/DATABASE_URL must be set/);
  });
});
