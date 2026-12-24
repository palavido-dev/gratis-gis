// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Apply the repo's Prisma migrations to a database that does not have
// pg_partman. The partition migration's create_parent call is replaced
// with the monthly partitions that call would create. This is a
// limitation of the stock PostGIS image, not proof that
// partman.create_parent ran. The CI job that migrates the project
// Postgres image is that proof.

import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { withFileLock } from './file-lock.js';

/**
 * Some migrations change cluster-wide state (ALTER ROLE sets the app
 * role's statement_timeout). Each pg spec migrates its own database,
 * but parallel Jest workers on one server then update the same role
 * row and one fails with "tuple concurrently updated". Only those
 * migrations run under this lock, one suite at a time. Locking the
 * whole run made every pg spec queue behind the others (47 specs by
 * 167 migrations), and a late one timed out waiting.
 */
// Under the package's own node_modules cache rather than the shared
// system temp dir, so no other user can create or swap the lock.
const LOCK_DIR = join(process.cwd(), 'node_modules', '.cache', 'gratis-gis');
const MIGRATION_LOCK = join(LOCK_DIR, 'test-migrations.lock');

export function rewritePartitionMigration(sql: string): string {
  const cut = sql.indexOf('SELECT partman.create_parent');
  const resume = sql.indexOf('-- 6. Move existing data');
  if (cut < 0 || resume < 0) {
    throw new Error('partition migration no longer has the partman markers');
  }
  const head = sql
    .slice(0, cut)
    .replace(/CREATE SCHEMA IF NOT EXISTS partman;\s*/g, '')
    .replace(/CREATE EXTENSION IF NOT EXISTS pg_partman SCHEMA partman;\s*/g, '')
    // The same statement after prisma/guard-extensions.mjs has wrapped it.
    .replace(/DO \$gg_ext\$ BEGIN IF NOT EXISTS \(SELECT 1 FROM pg_extension WHERE extname = 'pg_partman'\)[\s\S]*?END \$gg_ext\$;\s*/g, '');
  const partitions = `
DO $$
DECLARE
  m date := DATE '2025-01-01';
  horizon date := (date_trunc('month', now()) + interval '6 months')::date;
BEGIN
  WHILE m < horizon LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS %I PARTITION OF observation FOR VALUES FROM (%L) TO (%L)',
      'observation_p' || to_char(m, 'YYYYMM'),
      m::timestamptz,
      (m + interval '1 month')::date::timestamptz
    );
    m := (m + interval '1 month')::date;
  END LOOP;
END $$;
`;
  return head + partitions + sql.slice(resume);
}

/**
 * Apply the migrations in name order. `upTo` (a migration folder name)
 * stops before that migration, for upgrade tests that put rows in
 * place first and then apply the rest with a second call and `from`.
 */
export function applyTestMigrations(
  url: string,
  migrationsDir: string,
  range: { upTo?: string; from?: string } = {},
): void {
  mkdirSync(LOCK_DIR, { recursive: true, mode: 0o700 });
  applyAll(url, migrationsDir, range);
}

/** True when a migration changes roles or server settings, which Postgres keeps once per cluster. */
export function changesClusterState(sql: string): boolean {
  return /\b(?:ALTER|CREATE|DROP)\s+(?:ROLE|USER)\b|\bALTER\s+SYSTEM\b/i.test(sql);
}

function applyAll(
  url: string,
  migrationsDir: string,
  range: { upTo?: string; from?: string },
): void {
  const dirs = readdirSync(migrationsDir)
    .filter((name) => name !== 'migration_lock.toml')
    .filter((name) => range.upTo === undefined || name < range.upTo)
    .filter((name) => range.from === undefined || name >= range.from)
    .sort();
  for (const dir of dirs) {
    const file = join(migrationsDir, dir, 'migration.sql');
    let sql = readFileSync(file, 'utf8');
    if (dir.startsWith('20260508081000')) sql = rewritePartitionMigration(sql);
    const run = () =>
      spawnSync('psql', [url, '-v', 'ON_ERROR_STOP=1'], {
        input: sql,
        encoding: 'utf8',
      });
    const result = changesClusterState(sql) ? withFileLock(MIGRATION_LOCK, run) : run();
    if (result.status !== 0) {
      throw new Error(`migration ${dir} failed\n${result.stderr}\n${result.stdout}`);
    }
  }
}
