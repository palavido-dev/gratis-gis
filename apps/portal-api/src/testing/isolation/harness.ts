// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Boots the real API (AppModule, every controller, guard, pipe and
// interceptor) on a random local port against a migrated test database,
// for the two-organization isolation suites.
//
// What is real: routing, the global JwtAuthGuard (including @Public
// handling, API keys and the passport JWT path), AuthSyncService (the
// claims to user mapping, the org checks in multi mode), every
// controller, service and database query.
//
// What is replaced, and why:
// - The passport `jwt` strategy verifies tokens with a key made for
//   this run instead of Keycloak's JWKS. Its `validate` is the real
//   JwtStrategy.validate, so the azp check and AuthSyncService run.
// - Object storage is an in-memory S3 behind the real StorageService
//   (no S3 server here); see testing/memory-s3.ts.
// - Lifecycle hooks (onModuleInit and friends) are switched off except
//   on the database client and the import staging folder, so no
//   worker loop, cron, Keycloak call or bucket check runs. Requests
//   that enqueue jobs still write their job rows; nothing claims them.
// - Outbound HTTP from the app is refused: only calls to the app's
//   own port go through `fetch`.

import { OAUTH_WELL_KNOWN_PATHS } from '../../oauth/well-known.js';
import { generateKeyPairSync, createSign, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { NotFoundException, ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ModulesContainer } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { WsAdapter } from '@nestjs/platform-ws';
import { PassportStrategy } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard } from '@nestjs/throttler';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { Pool } from 'pg';

import { AppModule } from '../../app.module.js';
import {
  AccountExistsException,
  KeycloakAdminService,
  type KeycloakUserRep,
} from '../../admin/keycloak-admin.service.js';
import { AuthSyncService } from '../../auth/auth-sync.service.js';
import { SystemSettingsService } from '../../notifications/system-settings.service.js';
import { LeaderElectionService } from '../../cron/leader-election.service.js';
import {
  JwtStrategy,
  type KeycloakClaims,
  type ProviderOnlyRequest,
} from '../../auth/jwt.strategy.js';
import { ProviderOnlyService } from '../../auth/provider-only.service.js';
import { parseJwtAllowedAzp } from '../../auth/jwt-allowed-azp.js';
import { configureBodyParsers, rejectRepeatedQueryKeys } from '../../common/body-limits.js';
import { requestIdMiddleware } from '../../common/public-error.js';
import { resetTenancyModeForTests, type TenancyMode } from '../../common/tenancy.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { IngestStagingService } from '../../ingest/ingest-staging.service.js';
import { StorageService } from '../../storage/storage.service.js';
import { StorageLedgerService } from '../../storage/storage-ledger.service.js';
import { withMemoryS3 } from '../memory-s3.js';
import { applyTestMigrations } from '../apply-test-migrations.js';

export const TEST_ISSUER = 'http://isolation.test/realms/gratis-gis';

/** Lifecycle hooks that stay on: the database client and the staging folder. */
const KEEP_HOOKS = new Set<unknown>([PrismaService, IngestStagingService]);
/** Services whose destroy hook closes a connection the app opened itself. */
const DESTROY_KEPT = new Set(['PrismaService', 'TileCacheService']);
function keepsHooks(inst: object, metatype: unknown): boolean {
  return KEEP_HOOKS.has(metatype) || inst instanceof ThrottlerGuard;
}

/** Nest library modules whose hooks run as in production. */
const LIBRARY_MODULES = new Set([
  'InternalCoreModule',
  'ConfigModule',
  'ConfigHostModule',
  'ThrottlerModule',
  'PassportModule',
]);
const HOOKS = [
  'onModuleInit',
  'onApplicationBootstrap',
  'onModuleDestroy',
  'beforeApplicationShutdown',
  'onApplicationShutdown',
] as const;

export function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

/**
 * ISOLATION_MANAGED_ADMIN=1 builds the multi-org test database the way a
 * managed server (Azure Database for PostgreSQL) hands it over: the
 * tables belong to an ordinary owner login, not a superuser, and the app
 * and system logins are made by an administrator that is not a superuser
 * either (CREATEROLE and BYPASSRLS, a member of the owner). The same
 * suite then runs through those logins. It is a stand-in: the real
 * administrator is checked on a real server.
 */
// The Restore to a time routes are off unless this is set; the suite exercises them.
process.env.PORTAL_RESTORE_TO_A_TIME = '1';
const MANAGED_ADMIN = process.env.ISOLATION_MANAGED_ADMIN === '1';

type ManagedLogins = { ownerRole: string; adminRole: string; ownerUrl: string; adminUrl: string };
const managedLogins = new Map<string, ManagedLogins>();

function withLogin(base: string, name: string, user: string, password: string): string {
  const u = new URL(databaseUrl(base, name));
  u.username = user;
  u.password = password;
  return u.toString();
}

async function createManagedDatabase(rootUrl: string, name: string): Promise<string> {
  const ownerRole = `${name}_own`.slice(0, 40);
  const adminRole = `${name}_adm`.slice(0, 40);
  const groupRole = `${name}_grp`.slice(0, 40);
  const azRole = `${name}_az`.slice(0, 40);
  const templateDb = `${name}_tpl`;
  const ownerPw = randomUUID().replaceAll('-', '');
  const adminPw = randomUUID().replaceAll('-', '');
  const infraDir = join(__dirname, '../../../../../infra/postgres');
  const setupSql = readFileSync(join(infraDir, 'external-db-setup.sql'), 'utf8');
  const hasPartman = async (url: string): Promise<boolean> => {
    const probe = new Pool({ connectionString: url, max: 1 });
    try {
      const r = await probe.query(
        "SELECT 1 FROM pg_available_extensions WHERE name = 'pg_partman'",
      );
      return (r.rowCount ?? 0) > 0;
    } finally {
      await probe.end();
    }
  };
  const asLogin = (url: string, user: string, password: string): string => {
    const u = new URL(url);
    u.username = user;
    u.password = password;
    return u.toString();
  };

  // On a real managed server rootUrl is already the platform's own
  // administrator (not a superuser, a member of the group that owns `public`)
  // and everything below runs through it. On a plain Postgres (CI, a laptop)
  // rootUrl is a superuser: it only stands in for the platform, by creating
  // an administrator like Azure's and a template database that looks the way
  // a managed server hands a new database over. From then on the stand-in
  // takes exactly the same steps as the real server.
  let url = rootUrl;
  let template = '';
  const root = new Pool({ connectionString: rootUrl, max: 1 });
  try {
    const me = await root.query('SELECT rolsuper FROM pg_roles WHERE rolname = current_user');
    if (me.rows[0]?.rolsuper === true) {
      const azPw = randomUUID().replaceAll('-', '');
      await root.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await root
        .query(`ALTER DATABASE ${templateDb} WITH IS_TEMPLATE false`)
        .catch(() => undefined);
      await root.query(`DROP DATABASE IF EXISTS ${templateDb} WITH (FORCE)`);
      for (const role of [adminRole, ownerRole, azRole, groupRole]) {
        await root.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
      }
      await root.query(`CREATE ROLE ${groupRole} NOLOGIN`);
      await root.query(
        `CREATE ROLE ${azRole} LOGIN PASSWORD '${azPw}' NOSUPERUSER CREATEDB CREATEROLE BYPASSRLS`,
      );
      await root.query(`GRANT ${groupRole} TO ${azRole} WITH ADMIN OPTION`);
      await root.query(`CREATE DATABASE ${templateDb}`);
      const tpl = new Pool({ connectionString: databaseUrl(rootUrl, templateDb), max: 1 });
      try {
        // The platform allows these extensions and installs them.
        const names = [
          ...setupSql.matchAll(/^CREATE EXTENSION IF NOT EXISTS\s+("?)([\w-]+)\1\s*;/gm),
        ].map((m) => m[2]!);
        for (const ext of names) await tpl.query(`CREATE EXTENSION IF NOT EXISTS "${ext}"`);
        // Azure's public schema belongs to an administrators' group and gives
        // everyone else only USAGE; the administrator is a member of the group.
        await tpl.query(`ALTER SCHEMA public OWNER TO ${groupRole}`);
        await tpl.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
        await tpl.query('GRANT USAGE ON SCHEMA public TO PUBLIC');
        // Azure refuses CREATE EXTENSION to a login that is not an
        // administrator, even when the extension is installed. Do the same
        // for the owner, so only the guarded copy of the migrations can pass.
        await tpl.query(`
          CREATE FUNCTION pg_catalog.gg_test_refuse_extension() RETURNS event_trigger
          LANGUAGE plpgsql AS $f$
          BEGIN
            IF session_user = '${ownerRole}' THEN
              RAISE EXCEPTION 'permission denied to create extension "%": must be azure_pg_admin', 'any';
            END IF;
          END $f$`);
        await tpl.query(
          "CREATE EVENT TRIGGER gg_test_refuse_extension ON ddl_command_start WHEN TAG IN ('CREATE EXTENSION') EXECUTE FUNCTION pg_catalog.gg_test_refuse_extension()",
        );
      } finally {
        await tpl.end();
      }
      await root.query(`ALTER DATABASE ${templateDb} WITH IS_TEMPLATE true`);
      url = asLogin(rootUrl, azRole, azPw);
      template = ` TEMPLATE ${templateDb}`;
    }
  } finally {
    await root.end();
  }

  // The administrator's own steps, the same on a real server.
  const admin = new Pool({ connectionString: url, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    for (const role of [adminRole, ownerRole]) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    }
    await admin.query(`CREATE ROLE ${ownerRole} LOGIN PASSWORD '${ownerPw}' NOSUPERUSER`);
    await admin.query(
      `CREATE ROLE ${adminRole} LOGIN PASSWORD '${adminPw}' NOSUPERUSER CREATEROLE BYPASSRLS`,
    );
    await admin.query(`GRANT ${ownerRole} TO ${adminRole}`);
    // CREATE DATABASE ... OWNER needs the creating login to be a member of the
    // owner.
    await admin.query(`GRANT ${ownerRole} TO CURRENT_USER`);
    await admin.query(`CREATE DATABASE ${name} OWNER ${ownerRole}${template}`);
    if (template) await admin.query(`GRANT ${groupRole} TO ${adminRole}`);
  } finally {
    await admin.end();
  }
  if (template) {
    const cleanup = new Pool({ connectionString: rootUrl, max: 1 });
    try {
      await cleanup.query(`ALTER DATABASE ${templateDb} WITH IS_TEMPLATE false`);
      await cleanup.query(`DROP DATABASE IF EXISTS ${templateDb} WITH (FORCE)`);
    } finally {
      await cleanup.end();
    }
  }
  // Set the database up the way a managed server hands it over, using the
  // same SQL files as infra/init-external-db.sh so the two cannot drift: the
  // administrator gives the owner CREATE on public and installs what the
  // migrations need; the owner may not create an extension. If a statement
  // in the file needs more than the administrator has, the owner ends up
  // without its rights and the migrations stop with "permission denied for
  // schema public", as on a managed server.
  const adminUrl = withLogin(rootUrl, name, adminRole, adminPw);
  const psqlFile = (loginUrl: string, file: string): void => {
    const r = spawnSync(
      'psql',
      [
        loginUrl,
        '-v',
        'ON_ERROR_STOP=1',
        '-q',
        '-v',
        `owner=${ownerRole}`,
        '-f',
        join(infraDir, file),
      ],
      { encoding: 'utf8' },
    );
    if (r.status !== 0) throw new Error(`${file} failed\n${r.stderr}`);
  };
  const dbUrl = databaseUrl(url, name);
  psqlFile(dbUrl, 'external-db-setup.sql');
  // The stock PostGIS image used by most CI runs has no pg_partman;
  // applyTestMigrations replaces the partman calls there. Where it exists,
  // the platform installs it (the stand-in's superuser, as an extension
  // outside the allow-list would be).
  if (await hasPartman(dbUrl))
    psqlFile(template ? databaseUrl(rootUrl, name) : dbUrl, 'external-db-partman.sql');
  const ownerUrl = withLogin(rootUrl, name, ownerRole, ownerPw);
  // The migrations run from a guarded copy, as on a real external database.
  const guardDir = mkdtempSync(join(tmpdir(), 'gg-guarded-migrations-'));
  try {
    const guarded = spawnSync(
      process.execPath,
      [
        join(__dirname, '../../../prisma/guard-extensions.mjs'),
        join(__dirname, '../../../prisma/migrations'),
        join(guardDir, 'migrations'),
      ],
      { encoding: 'utf8' },
    );
    if (guarded.status !== 0) throw new Error(`guard-extensions failed\n${guarded.stderr}`);
    applyTestMigrations(ownerUrl, join(guardDir, 'migrations'));
  } finally {
    rmSync(guardDir, { recursive: true, force: true });
  }
  managedLogins.set(name, { ownerRole, adminRole, ownerUrl, adminUrl });
  return ownerUrl;
}

/** A fresh database with the repo's migrations applied. */
export async function createMigratedDatabase(baseUrl: string, name: string): Promise<string> {
  if (MANAGED_ADMIN && name.startsWith('gg_isolation_multi')) {
    return createManagedDatabase(baseUrl, name);
  }
  const admin = new Pool({ connectionString: baseUrl, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const url = databaseUrl(baseUrl, name);
  applyTestMigrations(url, join(__dirname, '../../../prisma/migrations'));
  return url;
}

export async function dropDatabase(baseUrl: string, name: string): Promise<void> {
  const admin = new Pool({ connectionString: baseUrl, max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

/** The two restricted logins of one test database. */
export type LockLogins = { appUrl: string; systemUrl: string; appRole: string; systemRole: string };

/**
 * Create the app and system logins in a migrated test database with
 * the real `infra/postgres/create-db-roles.sh`, so the script is
 * exercised by every run. `baseUrl` must be a superuser. Role names
 * carry the database name: roles are cluster-wide and suites run side
 * by side, and the script resets a role's password.
 */
export function createLockLogins(baseUrl: string, name: string): LockLogins {
  const appRole = `${name}_app`.slice(0, 40);
  const systemRole = `${name}_sys`.slice(0, 40);
  const appPw = randomUUID().replaceAll('-', '');
  const sysPw = randomUUID().replaceAll('-', '');
  // With the managed flag on, never fall back to the superuser setup: a
  // renamed database would otherwise pass without testing what it claims.
  if (MANAGED_ADMIN && !managedLogins.has(name)) {
    throw new Error(
      `ISOLATION_MANAGED_ADMIN=1 but ${name} was not built with the managed logins; ` +
        'the managed run would silently test the superuser setup.',
    );
  }
  const script = join(__dirname, '../../../../../infra/postgres/create-db-roles.sh');
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      // On a managed-style run the script is driven by the administrator
      // login, not a superuser.
      OWNER_DATABASE_URL: managedLogins.get(name)?.adminUrl ?? databaseUrl(baseUrl, name),
      APP_DB_PASSWORD: appPw,
      SYSTEM_DB_PASSWORD: sysPw,
      APP_ROLE: appRole,
      SYSTEM_ROLE: systemRole,
    },
  });
  if (result.status !== 0) {
    throw new Error(`create-db-roles.sh failed\n${result.stderr}\n${result.stdout}`);
  }
  const as = (user: string, password: string): string => {
    const u = new URL(databaseUrl(baseUrl, name));
    u.username = user;
    u.password = password;
    return u.toString();
  };
  return {
    appUrl: as(appRole, appPw),
    systemUrl: as(systemRole, sysPw),
    appRole,
    systemRole,
  };
}

/** Drop the logins after their database is gone. */
export async function dropLockLogins(baseUrl: string, logins: LockLogins): Promise<void> {
  const admin = new Pool({ connectionString: baseUrl, max: 1 });
  try {
    for (const role of [logins.appRole, logins.systemRole]) {
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
    }
    // Managed-style run: the administrator granted the memberships and
    // owned the logins, so it goes after them, and the owner last.
    const managedName = [...managedLogins.keys()].find(
      (n) => logins.appRole === `${n}_app`.slice(0, 40),
    );
    if (managedName) {
      const m = managedLogins.get(managedName)!;
      for (const role of [
        m.adminRole,
        m.ownerRole,
        `${managedName}_az`.slice(0, 40),
        `${managedName}_grp`.slice(0, 40),
      ]) {
        await admin.query(`DROP ROLE IF EXISTS ${role}`);
      }
      managedLogins.delete(managedName);
    }
  } finally {
    await admin.end();
  }
}

// ---------------------------------------------------------------------------
// Test tokens

type KeyPair = { privateKey: string; publicKey: string };
let keys: KeyPair | undefined;

function keyPair(): KeyPair {
  if (!keys) {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    keys = {
      privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      publicKey: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    };
  }
  return keys;
}

const b64url = (v: string | Buffer): string => Buffer.from(v).toString('base64url');

/** An RS256 access token shaped like Keycloak's, signed with this run's key. */
export function signTestToken(claims: Omit<KeycloakClaims, 'azp'> & { azp?: string }): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'isolation' }));
  const body = b64url(
    JSON.stringify({
      azp: 'portal-web',
      typ: 'Bearer',
      iss: TEST_ISSUER,
      iat: now,
      exp: now + 3600,
      ...claims,
    }),
  );
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${body}`);
  return `${header}.${body}.${b64url(signer.sign(keyPair().privateKey))}`;
}

/**
 * The passport `jwt` strategy with a local key. `validate` is the real
 * JwtStrategy.validate (azp allowlist, then AuthSyncService).
 */
class TestJwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  private readonly allowedAzp = parseJwtAllowedAzp();

  constructor(
    private readonly authSync: AuthSyncService,
    private readonly providerOnly: ProviderOnlyService,
  ) {
    super({
      passReqToCallback: true,
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      algorithms: ['RS256'],
      issuer: TEST_ISSUER,
      secretOrKey: keyPair().publicKey,
    });
  }

  validate(req: ProviderOnlyRequest, payload: KeycloakClaims): ReturnType<JwtStrategy['validate']> {
    return JwtStrategy.prototype.validate.call(this as unknown as JwtStrategy, req, payload);
  }
}

// ---------------------------------------------------------------------------
// In-memory object storage

/**
 * The real StorageService with an in-memory S3 behind it (see
 * testing/memory-s3.ts). Key building, the owner check, signing and
 * the usage ledger all run as in production; only the bytes live in a
 * map. Topics reach the map with `memoryS3Of(app.get(StorageService))`.
 */
export function memoryStorage(real: StorageService): StorageService {
  return withMemoryS3(real);
}

// ---------------------------------------------------------------------------
// In-memory Keycloak realm

/**
 * One shared realm for every org, as on a real multi-org install: the
 * realm lists every user, and the API must keep each org to its own.
 * Realm-wide settings (identity providers, MFA, SMTP) are not modelled
 * and fail as a Keycloak outage would.
 */
export class MemoryRealm {
  readonly users = new Map<string, KeycloakUserRep>();
  /** Redirect origins the web client accepts (see ensureWebClientHost). */
  readonly clientOrigins = new Set<string>();
  /** Ids that were sent a setup email, one entry per send. */
  readonly setupEmails: string[] = [];
  /** Required actions given to created users, by id. */
  readonly requiredActions = new Map<string, string[]>();
  /** Tests: called first in each method of the Keycloak admin client; may throw. */
  onCall: ((method: string) => void) | undefined;

  add(u: { id: string; username: string; email: string; org: string; orgRole: string }): void {
    this.users.set(u.id, {
      id: u.id,
      username: u.username,
      email: u.email,
      enabled: true,
      fullName: u.username,
      attributes: { org: [u.org], org_role: [u.orgRole] },
    });
  }

  private find(id: string): KeycloakUserRep {
    const u = this.users.get(id);
    if (!u) throw new NotFoundException(`Keycloak user ${id} not found`);
    return u;
  }

  wrap(real: KeycloakAdminService): KeycloakAdminService {
    const users = this.users;
    const find = (id: string): KeycloakUserRep => this.find(id);
    const add = (u: Parameters<MemoryRealm['add']>[0]): void => this.add(u);
    const clientOrigins = this.clientOrigins;
    const setupEmails = this.setupEmails;
    const requiredActions = this.requiredActions;
    const call = (method: string): void => this.onCall?.(method);
    const overrides: Record<string, unknown> = {
      isConfigured: () => true,
      async onApplicationBootstrap() {},
      async listUsers(opts: { search?: string; first?: number; max?: number } = {}) {
        const all = [...users.values()].filter(
          (u) =>
            !opts.search ||
            u.username.includes(opts.search) ||
            (u.email ?? '').includes(opts.search),
        );
        const first = opts.first ?? 0;
        return all.slice(first, first + (opts.max ?? 100)).map((u) => ({ ...u }));
      },
      async listServiceAccountUsernames() {
        return new Set<string>();
      },
      async findUserIdByUsername(username: string) {
        return [...users.values()].find((u) => u.username === username)?.id ?? null;
      },
      async isUsernameEnabled(username: string) {
        return [...users.values()].find((u) => u.username === username)?.enabled ?? false;
      },
      async getUser(id: string) {
        return { ...find(id) };
      },
      async findAccountsByUsernameOrEmail(username: string, email: string | undefined) {
        call('findAccountsByUsernameOrEmail');
        return [...users.values()]
          .filter((u) => u.username === username || (email !== undefined && u.email === email))
          .map((u) => ({ ...u }));
      },
      // Like Keycloak: read the whole list, wait, write the whole list
      // back. Two overlapping calls lose one address unless the caller
      // serializes them.
      addressRegistrationConfigured() {
        return true;
      },
      async ensureWebClientHosts(origins: string[]) {
        call('ensureWebClientHost');
        const snapshot = [...clientOrigins];
        await new Promise((r) => setTimeout(r, 40));
        clientOrigins.clear();
        for (const o of [...snapshot, ...origins]) clientOrigins.add(o);
      },
      async ensureWebClientHost(origin: string) {
        await (overrides.ensureWebClientHosts as (o: string[]) => Promise<void>)([origin]);
      },
      async webClientMissingHosts(origins: string[]) {
        call('webClientMissingHosts');
        return origins.filter((o) => !clientOrigins.has(o));
      },
      async createUser(input: {
        username: string;
        email: string;
        org?: string;
        orgRole?: string;
        requiredActions?: string[];
      }) {
        call('createUser');
        const lower = input.email.toLowerCase();
        for (const u of users.values()) {
          if ((u.email ?? '').toLowerCase() === lower) throw new AccountExistsException();
        }
        const id = randomUUID();
        if (input.requiredActions) requiredActions.set(id, input.requiredActions);
        add({
          id,
          username: input.username,
          email: input.email,
          org: input.org ?? '',
          orgRole: input.orgRole ?? 'viewer',
        });
        return { ...find(id) };
      },
      async updateUser(id: string, patch: Partial<KeycloakUserRep>) {
        const u = find(id);
        Object.assign(u, patch);
        return { ...u };
      },
      async deleteUser(id: string) {
        find(id);
        users.delete(id);
      },
      async sendExecuteActionsEmail(id: string) {
        call('sendExecuteActionsEmail');
        find(id);
        setupEmails.push(id);
      },
    };
    return new Proxy(real, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && prop in overrides) return overrides[prop];
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  }
}

// ---------------------------------------------------------------------------
// Boot

export type HarnessOptions = {
  mode: TenancyMode;
  databaseUrl: string;
  /**
   * Multi mode with the database lock on: the app connects as
   * `databaseUrl` (a restricted login) and system work as this URL.
   * Undefined leaves SYSTEM_DATABASE_URL unset.
   */
  systemDatabaseUrl?: string | undefined;
  /** GRATIS_OPERATOR_ORG_ID at boot; undefined leaves it unset. */
  operatorOrgId?: string | undefined;
  /**
   * CLOUD_BASE_DOMAIN at boot. Set, the install routes every request
   * to an org by the address it was sent to (`<slug>.<base>`, in
   * X-Forwarded-Host); unset, it does not.
   */
  baseDomain?: string | undefined;
  /** Scheme of org addresses in links the API builds; `https` when unset. */
  tenantScheme?: 'http' | 'https' | undefined;
};

export type IsolationApp = {
  app: INestApplication;
  baseUrl: string;
  realm: MemoryRealm;
  close(): Promise<void>;
};

const ENV_FOR_BOOT: Record<string, string> = {
  ENABLE_CRONS: 'false',
  NODE_ENV: 'test',
  KEYCLOAK_URL: 'http://isolation.test',
  KEYCLOAK_REALM: 'gratis-gis',
  S3_ENDPOINT: 'http://127.0.0.1:9',
  S3_ACCESS_KEY: 'test',
  S3_SECRET_KEY: 'test',
  S3_BUCKET: 'gratisgis',
  CREDENTIAL_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  PORTAL_BASE_URL: 'https://portal.example.test',
  PORTAL_SCRIPTS_ENABLED: 'false',
  PORTAL_MAP_BOOKS_ENABLED: '1',
  UPDATE_CHECK: 'off',
};

const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

function restoreEnv(): void {
  for (const [k, v] of savedEnv) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
}

const realFetch = globalThis.fetch;

/**
 * `fetch` for the test's own requests. The app's outbound calls go
 * through `globalThis.fetch` (see test-setup), which this harness
 * limits to the app's own address.
 */
export function testFetch(input: string, init?: RequestInit): Promise<Response> {
  return realFetch(input, init);
}

export async function bootIsolationApp(opts: HarnessOptions): Promise<IsolationApp> {
  const stagingDir = mkdtempSync(join(tmpdir(), 'gg-isolation-'));
  for (const [k, v] of Object.entries(ENV_FOR_BOOT)) setEnv(k, v);
  setEnv('DATABASE_URL', opts.databaseUrl);
  setEnv('SYSTEM_DATABASE_URL', opts.systemDatabaseUrl);
  setEnv('GRATIS_TENANCY_TRACE', opts.systemDatabaseUrl === undefined ? undefined : '1');
  setEnv('DB_POOL_MAX', '6');
  setEnv('STAGING_DIR', stagingDir);
  setEnv('TILE_CACHE_DIR', join(stagingDir, 'tiles'));
  setEnv('BACKUP_DIR', join(stagingDir, 'backups'));
  setEnv('GRATIS_TENANCY', opts.mode === 'multi' ? 'multi' : undefined);
  setEnv('GRATIS_OPERATOR_ORG_ID', opts.operatorOrgId);
  // Left alone unless the caller asks for address routing, so a spec
  // that sets its own base domain (the operator spec) keeps it.
  if (opts.baseDomain !== undefined) {
    setEnv('CLOUD_BASE_DOMAIN', opts.baseDomain);
    setEnv('OPERATOR_TENANT_SCHEME', opts.tenantScheme ?? 'https');
  }
  resetTenancyModeForTests();

  const realm = new MemoryRealm();
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(JwtStrategy)
    .useFactory({
      factory: (a: AuthSyncService, p: ProviderOnlyService) => new TestJwtStrategy(a, p),
      inject: [AuthSyncService, ProviderOnlyService],
    })
    .overrideProvider(KeycloakAdminService)
    .useFactory({
      factory: (settings: SystemSettingsService, leader: LeaderElectionService) =>
        // Opt in to a real Keycloak (see operator.keycloak.live.pg.spec.ts).
        process.env.ISOLATION_REAL_KEYCLOAK === '1'
          ? new KeycloakAdminService(settings, leader)
          : realm.wrap(new KeycloakAdminService(settings, leader)),
      inject: [SystemSettingsService, LeaderElectionService],
    })
    .overrideProvider(StorageService)
    .useFactory({
      factory: (cfg: ConfigService, ledger: StorageLedgerService) =>
        memoryStorage(new StorageService(cfg, ledger)),
      inject: [ConfigService, StorageLedgerService],
    })
    .compile();

  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: ['error'] });

  // Lifecycle hooks off, except on the database client and staging.
  const container = app.get(ModulesContainer);
  for (const mod of container.values()) {
    // Framework modules (throttler, config, passport) need their hooks.
    if (LIBRARY_MODULES.has(mod.metatype?.name ?? '')) continue;
    for (const wrapper of mod.providers.values()) {
      const inst = wrapper.instance as Record<string, unknown> | null | undefined;
      if (!inst || typeof inst !== 'object' || keepsHooks(inst, wrapper.metatype)) continue;
      for (const hook of HOOKS) {
        // Destroy hooks that end connections the app opened itself. Left
        // stripped, those sessions outlive app.close() and the database
        // drop ends them (a 57P01 error event in a later spec).
        // MetricsModule provides PrismaService a second time (useExisting)
        // through a wrapper that the keep list by metatype does not match,
        // and that wrapper stripped its destroy hook. Only the destroy
        // hook is kept; the start-up hooks stay off, as before.
        if (hook === 'onModuleDestroy' && DESTROY_KEPT.has(inst.constructor?.name as string))
          continue;
        if (typeof inst[hook] === 'function') inst[hook] = async () => undefined;
      }
    }
  }

  // The same request pipeline main.ts builds.
  app.use('/api/public', rejectRepeatedQueryKeys);
  configureBodyParsers(app);
  app.use(requestIdMiddleware);
  app.useWebSocketAdapter(new WsAdapter(app));
  app.set('trust proxy', 1);
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  app.setGlobalPrefix('api', { exclude: ['/health', '/docs', ...OAUTH_WELL_KNOWN_PATHS] });

  await app.listen(0, '127.0.0.1');
  const addr = app.getHttpServer().address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith(baseUrl)) return realFetch(input, init);
    const realKeycloak =
      process.env.ISOLATION_REAL_KEYCLOAK === '1' && process.env.KEYCLOAK_INTERNAL_URL;
    if (realKeycloak && url.startsWith(realKeycloak)) return realFetch(input, init);
    throw new Error(`outbound HTTP is off in the isolation harness: ${new URL(url).host}`);
  }) as typeof fetch;

  return {
    app,
    baseUrl,
    realm,
    async close() {
      globalThis.fetch = realFetch;
      await app.close();
      restoreEnv();
      resetTenancyModeForTests();
      rmSync(stagingDir, { recursive: true, force: true });
    },
  };
}
