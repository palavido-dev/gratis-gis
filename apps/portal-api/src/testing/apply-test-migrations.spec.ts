// SPDX-License-Identifier: AGPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { changesClusterState, rewritePartitionMigration } from './apply-test-migrations.js';

describe('changesClusterState', () => {
  it('flags role and server-setting changes', () => {
    expect(changesClusterState("EXECUTE format('ALTER ROLE %I SET x = 1', r)")).toBe(true);
    expect(changesClusterState('create role app login')).toBe(true);
    expect(changesClusterState('ALTER SYSTEM SET work_mem = 1')).toBe(true);
  });

  it('leaves ordinary schema changes unlocked', () => {
    expect(changesClusterState('ALTER TABLE item ADD COLUMN a int')).toBe(false);
    expect(changesClusterState('GRANT SELECT ON item TO app')).toBe(false);
  });

  it('still catches the migration that sets the app role statement_timeout', () => {
    const dir = join(__dirname, '../../prisma/migrations');
    const hits = readdirSync(dir)
      .filter((n) => n !== 'migration_lock.toml')
      .filter((n) => changesClusterState(readFileSync(join(dir, n, 'migration.sql'), 'utf8')));
    expect(hits).toContain('20260518150000_app_role_statement_timeout');
  });
});

describe('rewritePartitionMigration', () => {
  const tail = "SELECT partman.create_parent('public.observation');\n-- 6. Move existing data\nSELECT 1;";

  it('drops a plain CREATE EXTENSION pg_partman', () => {
    const out = rewritePartitionMigration(
      `CREATE SCHEMA IF NOT EXISTS partman;\nCREATE EXTENSION IF NOT EXISTS pg_partman SCHEMA partman;\n${tail}`,
    );
    expect(out).not.toMatch(/CREATE EXTENSION/);
  });

  it('drops the same statement once prisma/guard-extensions.mjs has wrapped it', () => {
    const wrapped =
      "DO $gg_ext$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_partman') THEN BEGIN CREATE EXTENSION \"pg_partman\" SCHEMA \"partman\"; EXCEPTION WHEN insufficient_privilege THEN RAISE EXCEPTION 'x' USING ERRCODE = '42501'; END; END IF; END $gg_ext$;";
    const out = rewritePartitionMigration(`CREATE SCHEMA IF NOT EXISTS partman;\n${wrapped}\n${tail}`);
    expect(out).not.toMatch(/CREATE EXTENSION/);
    expect(out).not.toMatch(/gg_ext/);
  });
});
