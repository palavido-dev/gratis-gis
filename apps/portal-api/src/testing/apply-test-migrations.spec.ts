// SPDX-License-Identifier: AGPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { changesClusterState } from './apply-test-migrations.js';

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
