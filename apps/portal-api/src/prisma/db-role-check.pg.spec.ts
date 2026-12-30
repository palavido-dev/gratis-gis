// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The two restricted logins, against a real server: run
 * infra/postgres/create-db-roles.sh on a throwaway database, then
 * check what the boot check reads for the owner, the app login and
 * the system login. Needs a login that may create roles and
 * databases, and `psql` on the path. Skipped unless TEST_DATABASE_URL
 * is set.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import { Client } from 'pg';

import { resetTenancyModeForTests } from '../common/tenancy';
import { PrismaService } from './prisma.service';
import { assertDbRole, assertDbRoleForUrl } from './db-role-check';

const TEST_URL = process.env.TEST_DATABASE_URL;
const hasPsql = spawnSync('psql', ['--version']).status === 0;
const d = TEST_URL && hasPsql ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the role pg suite would skip.',
  );
}

jest.setTimeout(60_000);

function withLogin(base: string, db: string, user?: string, password?: string): string {
  const u = new URL(base);
  u.pathname = `/${db}`;
  if (user) u.username = user;
  if (password) u.password = password;
  return u.toString();
}

d('database role split', () => {
  const suffix = randomBytes(4).toString('hex');
  const db = `gg_roles_${suffix}`;
  const appRole = `gg_app_${suffix}`;
  const sysRole = `gg_sys_${suffix}`;
  const appPw = randomBytes(12).toString('hex');
  const sysPw = randomBytes(12).toString('hex');
  let admin: Client;
  let ownerUrl = '';

  beforeAll(async () => {
    admin = new Client({ connectionString: TEST_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${db}`);
    ownerUrl = withLogin(TEST_URL!, db);
    const owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await owner.query('CREATE TABLE item (id int PRIMARY KEY)');
    // The multi-mode boot also checks that the lock is on.
    await owner.query('ALTER TABLE item ENABLE ROW LEVEL SECURITY');
    await owner.query('CREATE POLICY item_p ON item USING (true) WITH CHECK (true)');
    await owner.end();
    const run = spawnSync(
      'bash',
      [join(__dirname, '../../../../infra/postgres/create-db-roles.sh')],
      {
        env: {
          ...process.env,
          OWNER_DATABASE_URL: ownerUrl,
          APP_DB_PASSWORD: appPw,
          SYSTEM_DB_PASSWORD: sysPw,
          APP_ROLE: appRole,
          SYSTEM_ROLE: sysRole,
        },
        encoding: 'utf8',
      },
    );
    if (run.status !== 0) throw new Error(`create-db-roles.sh failed: ${run.stderr}`);
  });

  afterAll(async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${appRole}`);
    await admin.query(`DROP ROLE IF EXISTS ${sysRole}`);
    await admin.end();
  });

  it('the owner login is refused as an app login', async () => {
    const owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    try {
      await expect(assertDbRole('app', owner)).rejects.toThrow(/Refusing to start/);
    } finally {
      await owner.end();
    }
  });

  it('the app login passes as app and fails as system', async () => {
    const url = withLogin(TEST_URL!, db, appRole, appPw);
    await expect(assertDbRoleForUrl('app', url)).resolves.toMatchObject({
      role: appRole,
      bypassRls: false,
      ownedTables: 0,
    });
    await expect(assertDbRoleForUrl('system', url)).rejects.toThrow(/lacks BYPASSRLS/);
  });

  it('the system login passes as system and fails as app', async () => {
    const url = withLogin(TEST_URL!, db, sysRole, sysPw);
    await expect(assertDbRoleForUrl('system', url)).resolves.toMatchObject({
      role: sysRole,
      bypassRls: true,
    });
    await expect(assertDbRoleForUrl('app', url)).rejects.toThrow(/BYPASSRLS/);
  });

  it('both logins can read and write rows but not change tables', async () => {
    for (const [role, pw] of [
      [appRole, appPw],
      [sysRole, sysPw],
    ] as const) {
      const c = new Client({ connectionString: withLogin(TEST_URL!, db, role, pw) });
      await c.connect();
      try {
        await c.query('INSERT INTO item (id) VALUES ($1)', [role === appRole ? 1 : 2]);
        expect((await c.query('SELECT count(*)::int AS n FROM item')).rows[0].n).toBeGreaterThan(0);
        await expect(c.query('DROP TABLE item')).rejects.toThrow(/must be owner/);
      } finally {
        await c.end();
      }
    }
  });

  it('tables the owner adds later are covered, and a second run changes nothing', async () => {
    const owner = new Client({ connectionString: ownerUrl });
    await owner.connect();
    await owner.query('CREATE TABLE later (id int)');
    await owner.end();
    const c = new Client({ connectionString: withLogin(TEST_URL!, db, appRole, appPw) });
    await c.connect();
    try {
      await c.query('INSERT INTO later (id) VALUES (1)');
    } finally {
      await c.end();
    }
  });

  describe('PrismaService boot', () => {
    const saved = {
      url: process.env.DATABASE_URL,
      mode: process.env.GRATIS_TENANCY,
      sys: process.env.SYSTEM_DATABASE_URL,
    };
    afterEach(() => {
      for (const [k, v] of [
        ['DATABASE_URL', saved.url],
        ['GRATIS_TENANCY', saved.mode],
        ['SYSTEM_DATABASE_URL', saved.sys],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      resetTenancyModeForTests();
    });

    async function boot(url: string, mode: string | undefined, sys?: string): Promise<void> {
      process.env.DATABASE_URL = url;
      if (mode) process.env.GRATIS_TENANCY = mode;
      else delete process.env.GRATIS_TENANCY;
      if (sys) process.env.SYSTEM_DATABASE_URL = sys;
      else delete process.env.SYSTEM_DATABASE_URL;
      resetTenancyModeForTests();
      const svc = new PrismaService();
      try {
        await svc.onModuleInit();
      } finally {
        await svc.onApplicationShutdown();
      }
    }

    it('refuses to start in multi mode as the owner', async () => {
      await expect(boot(ownerUrl, 'multi', ownerUrl)).rejects.toThrow(/Refusing to start/);
    });

    it('refuses to start in multi mode with no system login set', async () => {
      await expect(
        boot(withLogin(TEST_URL!, db, appRole, appPw), 'multi'),
      ).rejects.toThrow(/SYSTEM_DATABASE_URL must be set in multi mode/);
    });

    it('starts in multi mode as the app login, with a system login set', async () => {
      await expect(
        boot(
          withLogin(TEST_URL!, db, appRole, appPw),
          'multi',
          withLogin(TEST_URL!, db, sysRole, sysPw),
        ),
      ).resolves.toBeUndefined();
    });

    it('refuses to start in multi mode when the system login is the app login', async () => {
      const appUrl = withLogin(TEST_URL!, db, appRole, appPw);
      await expect(boot(appUrl, 'multi', appUrl)).rejects.toThrow(/SYSTEM_DATABASE_URL/);
    });

    it('refuses to start in multi mode when the lock is off, and starts again when it is back', async () => {
      const appUrl = withLogin(TEST_URL!, db, appRole, appPw);
      const sysUrl = withLogin(TEST_URL!, db, sysRole, sysPw);
      const owner = new Client({ connectionString: ownerUrl });
      await owner.connect();
      try {
        await owner.query('ALTER TABLE item DISABLE ROW LEVEL SECURITY');
        await expect(boot(appUrl, 'multi', sysUrl)).rejects.toThrow(/row-level security lock is off/);
        // Single mode does not care.
        await expect(boot(ownerUrl, undefined)).resolves.toBeUndefined();
        // Nothing locked at all, and no policy to point at.
        await owner.query('DROP POLICY item_p ON item');
        await expect(boot(appUrl, 'multi', sysUrl)).rejects.toThrow(/no table in the public schema/);
        await owner.query('CREATE POLICY item_p ON item USING (true) WITH CHECK (true)');
        await owner.query('ALTER TABLE item ENABLE ROW LEVEL SECURITY');
        await expect(boot(appUrl, 'multi', sysUrl)).resolves.toBeUndefined();
      } finally {
        await owner.query('DROP POLICY IF EXISTS item_p ON item');
        await owner.query('CREATE POLICY item_p ON item USING (true) WITH CHECK (true)');
        await owner.query('ALTER TABLE item ENABLE ROW LEVEL SECURITY');
        await owner.end();
      }
    });

    it('single mode starts as the owner, as before', async () => {
      await expect(boot(ownerUrl, undefined)).resolves.toBeUndefined();
    });
  });
});

d('role bypasses and the script, with a table owner that is not a superuser', () => {
  const suffix = randomBytes(4).toString('hex');
  const db = `gg_own_${suffix}`;
  const ownerRole = `gg_o_${suffix}`;
  const appRole = `gg_a_${suffix}`;
  const sysRole = `gg_s_${suffix}`;
  const memberRole = `gg_m_${suffix}`;
  const quietMemberRole = `gg_q_${suffix}`;
  const superGroup = `gg_g_${suffix}`;
  const superMemberRole = `gg_u_${suffix}`;
  const pw = randomBytes(12).toString('hex');
  let admin: Client;
  let serverVersion = 0;

  const asRole = (role: string): string => withLogin(TEST_URL!, db, role, pw);

  function runScript(url: string) {
    return spawnSync('bash', [join(__dirname, '../../../../infra/postgres/create-db-roles.sh')], {
      env: {
        ...process.env,
        OWNER_DATABASE_URL: url,
        APP_DB_PASSWORD: pw,
        SYSTEM_DB_PASSWORD: pw,
        APP_ROLE: appRole,
        SYSTEM_ROLE: sysRole,
      },
      encoding: 'utf8',
    });
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: TEST_URL });
    await admin.connect();
    serverVersion = Number(
      (await admin.query('SHOW server_version_num')).rows[0].server_version_num,
    );
    await admin.query(`CREATE ROLE ${ownerRole} LOGIN PASSWORD '${pw}' NOSUPERUSER`);
    await admin.query(`CREATE DATABASE ${db} OWNER ${ownerRole}`);
    const owner = new Client({ connectionString: asRole(ownerRole) });
    await owner.connect();
    await owner.query('CREATE TABLE _prisma_migrations (id int)');
    await owner.query('CREATE TABLE item (id int PRIMARY KEY)');
    await owner.end();
    const run = runScript(withLogin(TEST_URL!, db));
    if (run.status !== 0) throw new Error(`create-db-roles.sh failed: ${run.stderr}`);
    // Bypasses an operator could set up by accident.
    await admin.query(`CREATE ROLE ${memberRole} LOGIN PASSWORD '${pw}' IN ROLE ${ownerRole}`);
    await admin.query(`CREATE ROLE ${superGroup} NOLOGIN SUPERUSER`);
    await admin.query(
      `CREATE ROLE ${superMemberRole} LOGIN PASSWORD '${pw}' IN ROLE ${superGroup}`,
    );
    // The script takes CONNECT away from PUBLIC, so a login that gets no right from a role must be given
    // it here: these cases test the role check, not the connect right.
    await admin.query(`GRANT CONNECT ON DATABASE ${db} TO ${superMemberRole}`);
    if (serverVersion >= 160000) {
      await admin.query(`CREATE ROLE ${quietMemberRole} LOGIN PASSWORD '${pw}'`);
      await admin.query(`GRANT ${ownerRole} TO ${quietMemberRole} WITH INHERIT FALSE`);
      await admin.query(`GRANT CONNECT ON DATABASE ${db} TO ${quietMemberRole}`);
    }
  });

  afterAll(async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    for (const r of [
      superMemberRole,
      superGroup,
      quietMemberRole,
      memberRole,
      appRole,
      sysRole,
      ownerRole,
    ]) {
      await admin.query(`DROP ROLE IF EXISTS ${r}`);
    }
    await admin.end();
  });

  it('the script uses the table owner for default privileges, not the superuser who ran it', async () => {
    const owner = new Client({ connectionString: asRole(ownerRole) });
    await owner.connect();
    await owner.query('CREATE TABLE later (id int)');
    await owner.end();
    const c = new Client({ connectionString: asRole(appRole) });
    await c.connect();
    try {
      await c.query('INSERT INTO later (id) VALUES (1)');
    } finally {
      await c.end();
    }
  });

  it('the script refuses to run as a login that is not a superuser', () => {
    const run = runScript(asRole(ownerRole));
    expect(run.status).not.toBe(0);
    expect(`${run.stdout}${run.stderr}`).toMatch(/as a database superuser/);
  });

  it('the plain app and system logins pass here', async () => {
    await expect(assertDbRoleForUrl('app', asRole(appRole))).resolves.toMatchObject({
      ownedTables: 0,
      memberOfSuperuser: false,
    });
    await expect(assertDbRoleForUrl('system', asRole(sysRole))).resolves.toMatchObject({
      bypassRls: true,
    });
  });

  it('a member of the owner role is refused as app and as system', async () => {
    await expect(assertDbRoleForUrl('app', asRole(memberRole))).rejects.toThrow(
      /member of the role that owns/,
    );
    await expect(assertDbRoleForUrl('system', asRole(memberRole))).rejects.toThrow(
      /member of the role that owns/,
    );
  });

  it('a member of the owner role with INHERIT FALSE is refused too', async () => {
    if (serverVersion < 160000) return; // GRANT ... WITH INHERIT needs PostgreSQL 16
    await expect(assertDbRoleForUrl('app', asRole(quietMemberRole))).rejects.toThrow(
      /member of the role that owns/,
    );
  });

  it('a member of a superuser role is refused as app and as system', async () => {
    await expect(assertDbRoleForUrl('app', asRole(superMemberRole))).rejects.toThrow(
      /member of a superuser role/,
    );
    await expect(assertDbRoleForUrl('system', asRole(superMemberRole))).rejects.toThrow(
      /member of a superuser role/,
    );
  });
});
