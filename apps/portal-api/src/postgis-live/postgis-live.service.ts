// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Pool } from 'pg';
import { filterDateDay, looseSqlExpr, looseText } from '@gratis-gis/shared-types';
import type {
  MapLayerFilter,
  MapLayerFilterClause,
  PostgisLiveLayerSnapshot,
  PostgisLiveService,
} from '@gratis-gis/shared-types';

import { PrismaService } from '../prisma/prisma.service.js';
import { CredentialService } from '../items/credential.service.js';
import { SharingService } from '../items/sharing.service.js';
import type { AuthUser } from '../auth/auth-sync.service.js';
import {
  listGeometryTablesPreview,
  MAX_TEST_CONNECTION_TABLES,
  type PostgisTablePreview,
} from './postgis-table-preview.js';
import {
  assertNotPortalDatabase,
  assertPostgisHost,
  isValidSrid,
  normalizePostgisHost,
  postgisGuardedStream,
} from './postgis-host.js';
import { compileSafeWhere } from './postgis-where.js';

export {
  listGeometryTablesPreview,
  MAX_TEST_CONNECTION_TABLES,
  type PostgisTablePreview,
} from './postgis-table-preview.js';

/**
 * #158 PostGIS live-read.
 *
 * Service that connects to a registered PostgreSQL + PostGIS
 * database, probes its tables, and serves bbox-filtered GeoJSON
 * to a portal map. The connection itself lives on a `service`
 * item with `protocol: 'postgis_live'`; the password is stored
 * encrypted via the existing ItemCredential pattern (auth kind
 * `basic`) so the browser never sees it.
 *
 * Per-request safety guards:
 *   - Connection pool is created lazily per service item id and
 *     cached; the pool reuses idle connections so a quick scroll
 *     across a map doesn't open and close PG connections on
 *     every viewport change.
 *   - `statement_timeout` is set on every connection check-out so
 *     a runaway query (bad index, accidental sequential scan on
 *     a multi-billion row table) can't tie up the database.
 *   - The schema and table names go through a strict identifier
 *     regex before they're interpolated into the SELECT. A saved
 *     whereClause is compiled to parameters (see postgis-where.ts)
 *     rather than pasted into the query.
 *   - Output rows are bounded by a hard cap so a wide bbox over
 *     a dense table can't fill the browser.
 *
 * Non-WGS84 geometry columns are reprojected with ST_Transform
 * on read (bbox into the source SRID for the GiST index; geometry
 * out to 4326 for GeoJSON). Structured MapLayer.filter compiles
 * to parameterized SQL on the same path.
 */
const MAX_FEATURES_PER_REQUEST = 5_000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;
const MIN_STATEMENT_TIMEOUT_MS = 1_000;
const MAX_STATEMENT_TIMEOUT_MS = 120_000;
const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

@Injectable()
export class PostgisLiveService_ {
  private readonly log = new Logger(PostgisLiveService_.name);
  /**
   * itemId -> pg Pool, lazily created and reused across requests;
   * idle connections close after a short timeout. One pool per service item, tagged with what it connects to and
   * which stored credential it used. A pool whose tag no longer
   * matches (host, port, database or role edited, or the password
   * replaced) is ended and rebuilt, so an edit takes effect on the
   * next request on every replica instead of after a restart.
   */
  private readonly pools = new Map<string, { key: string; pool: Pool }>();
  /** Whether each pool's database is UTF8, read once. */
  private readonly encodings = new WeakMap<Pool, boolean>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly credentials: CredentialService,
    private readonly sharing: SharingService,
  ) {}

  /**
   * Probe a registered service item: list every table in the
   * default schema (or `public` when none specified) that has a
   * geometry column, plus the schema + column inventory needed
   * to render and filter it. Idempotent: the wizard hits this
   * during create to seed `layers[]` on the service item and
   * again on demand from the detail page to refresh.
   */
  async probe(user: AuthUser, serviceItemId: string): Promise<PostgisLiveLayerSnapshot[]> {
    // Editors only. A probe lists every geometry table in the schema
    // with its columns, including tables the owner chose not to
    // publish, so a viewer of the item must not reach it.
    const item = await this.loadService(user, serviceItemId, { edit: true });
    const data = item.data as unknown as PostgisLiveService;
    const pool = await this.getPool(serviceItemId, data);
    const client = await this.connectSaved(pool);
    try {
      await applyStatementTimeout(client, data.statementTimeoutMs);
      const schema = data.defaultSchema ?? 'public';
      if (!IDENTIFIER_RE.test(schema)) {
        throw new BadRequestException(
          `Invalid schema name "${schema}". Schemas must match ` + `[A-Za-z_][A-Za-z0-9_]{0,62}.`,
        );
      }
      // List geometry columns first (one row per geometry column
      // per table). This is the canonical source of truth for
      // "tables PostGIS knows about in this schema."
      const geomRows = await client.query<{
        f_table_schema: string;
        f_table_name: string;
        f_geometry_column: string;
        coord_dimension: number;
        srid: number;
        type: string;
      }>(
        `SELECT f_table_schema, f_table_name, f_geometry_column,
                coord_dimension, srid, type
         FROM geometry_columns
         WHERE f_table_schema = $1
         ORDER BY f_table_name, f_geometry_column`,
        [schema],
      );
      // Every table's columns in one query rather than one per table.
      const allColumns = await client.query<{
        table_name: string;
        column_name: string;
        data_type: string;
      }>(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = $1
         ORDER BY table_name, ordinal_position`,
        [schema],
      );
      const columnsByTable = new Map<string, Array<{ column_name: string; data_type: string }>>();
      for (const c of allColumns.rows) {
        const list = columnsByTable.get(c.table_name) ?? [];
        list.push(c);
        columnsByTable.set(c.table_name, list);
      }
      const layers: PostgisLiveLayerSnapshot[] = [];
      for (const row of geomRows.rows) {
        const tableName = `${row.f_table_schema}.${row.f_table_name}`;
        const columns = {
          rows: (columnsByTable.get(row.f_table_name) ?? []).filter(
            (c) => c.column_name !== row.f_geometry_column,
          ),
        };
        // Seed the bbox from the planner's statistics. The old
        // TABLESAMPLE BERNOULLI (1) still read every page of every
        // table; ST_EstimatedExtent reads none. A table never
        // analyzed has no estimate and gets no bbox here; the detail
        // page can refresh it later.
        let bbox: [number, number, number, number] | undefined;
        try {
          const ext = await client.query<{
            minx: number;
            miny: number;
            maxx: number;
            maxy: number;
          }>(
            `SELECT ST_XMin(b) AS minx, ST_YMin(b) AS miny,
                    ST_XMax(b) AS maxx, ST_YMax(b) AS maxy
             FROM (
               SELECT ST_EstimatedExtent($1, $2, $3)::box2d AS b
             ) e`,
            [row.f_table_schema, row.f_table_name, row.f_geometry_column],
          );
          const r = ext.rows[0];
          if (
            r &&
            Number.isFinite(r.minx) &&
            Number.isFinite(r.miny) &&
            Number.isFinite(r.maxx) &&
            Number.isFinite(r.maxy)
          ) {
            bbox = [r.minx, r.miny, r.maxx, r.maxy];
          }
        } catch (err) {
          // Sample bbox is best-effort; an empty table or one
          // without a planner statistic returns no rows. Log and
          // continue.
          this.log.debug(
            `bbox sample skipped for ${tableName}: ${err instanceof Error ? err.message : err}`,
          );
        }
        layers.push({
          name: tableName,
          title: tableName,
          geometryColumn: row.f_geometry_column,
          geometryKind: row.type,
          srid: row.srid,
          columns: columns.rows.map((c) => ({ name: c.column_name, type: c.data_type })),
          ...(bbox ? { bbox } : {}),
        });
      }
      return layers;
    } finally {
      client.release();
    }
  }

  /**
   * Fetch features from a registered table as a GeoJSON
   * FeatureCollection. Bbox-filtered server-side via the &&
   * operator (uses the GiST index when present). Hard-capped at
   * MAX_FEATURES_PER_REQUEST so a wide bbox over a dense table
   * can't fill the model context.
   */
  async readFeatures(
    user: AuthUser,
    serviceItemId: string,
    args: {
      tableName: string;
      bbox?: [number, number, number, number];
      whereClause?: string;
      /**
       * #158 Phase 1.5: structured MapLayer.filter, compiled to a
       * parameterized SQL fragment server-side. Lets the visual
       * filter editor narrow the row set at the database instead
       * of pulling the bbox-wide result back to the browser and
       * filtering in MapLibre. `whereClause` is compiled to the same
       * kind of parameterized fragment. A clause the compiler cannot
       * check is refused.
       */
      filter?: MapLayerFilter | null;
      limit?: number;
    },
  ): Promise<{
    type: 'FeatureCollection';
    features: unknown[];
    truncated: boolean;
  }> {
    const item = await this.loadService(user, serviceItemId);
    const data = item.data as unknown as PostgisLiveService;
    const layer = (data.layers as PostgisLiveLayerSnapshot[] | undefined)?.find(
      (l) => l.name === args.tableName,
    );
    if (!layer) {
      throw new NotFoundException(`Table "${args.tableName}" is not registered on this service`);
    }
    const [schema, table] = splitTableName(args.tableName);
    if (!IDENTIFIER_RE.test(schema) || !IDENTIFIER_RE.test(table)) {
      throw new BadRequestException(
        'Schema and table names must match [A-Za-z_][A-Za-z0-9_]{0,62}',
      );
    }
    const geomCol = layer.geometryColumn;
    if (!IDENTIFIER_RE.test(geomCol)) {
      throw new BadRequestException('Invalid geometry column');
    }
    // #158 Phase 1.5: when the table's geometry column is in a
    // non-WGS84 SRID, we reproject the bbox into that SRID on the
    // WHERE side (so the GiST index still bites) and reproject
    // the geometry to 4326 on the SELECT side (so the wire format
    // stays WGS84 GeoJSON). Tables already in 4326 take the
    // unchanged fast path.
    // The SRID is interpolated into the SQL below, so it must be a
    // plain integer. Saves are checked too; this covers older rows.
    const srcSrid: unknown = layer.srid;
    if (!isValidSrid(srcSrid)) {
      throw new BadRequestException('Layer srid must be a positive whole number');
    }
    const needsReproject = srcSrid !== 4326;
    const where: string[] = [];
    const params: unknown[] = [];
    if (args.bbox) {
      const [minLng, minLat, maxLng, maxLat] = args.bbox;
      if (
        !isFiniteIn(minLng, -180, 180) ||
        !isFiniteIn(maxLng, -180, 180) ||
        !isFiniteIn(minLat, -90, 90) ||
        !isFiniteIn(maxLat, -90, 90)
      ) {
        throw new BadRequestException('bbox out of WGS84 range');
      }
      params.push(minLng, minLat, maxLng, maxLat);
      const envelope =
        `ST_MakeEnvelope($${params.length - 3}, $${params.length - 2}, ` +
        `$${params.length - 1}, $${params.length}, 4326)`;
      const envelopeInSrcSrid = needsReproject ? `ST_Transform(${envelope}, ${srcSrid})` : envelope;
      where.push(`${quoteIdent(geomCol)} && ${envelopeInSrcSrid}`);
    }
    if (args.whereClause && args.whereClause.trim().length > 0) {
      const clause = args.whereClause.trim();
      if (clause.length > 2000) {
        throw new BadRequestException('WHERE clause is too long (max 2000 chars)');
      }
      const allowed = new Set(layer.columns.map((c) => c.name));
      const compiled = compileSafeWhere(clause, allowed, params.length);
      where.push(`(${compiled.sql})`);
      params.push(...compiled.params);
    }
    // #158 Phase 1.5: structured filter -> parameterized SQL.
    // Each clause goes through compileFilterClause, which only
    // ever emits placeholder `$N` references for values (never
    // inlines them) and validates field names against the layer's
    // column inventory so a clause can't reference a column we
    // don't know about.
    if (args.filter) {
      const allowed = new Set(layer.columns.map((c) => c.name));
      const compiled = compileFilter(args.filter, allowed, params.length, await this.serverIsUtf8(serviceItemId, data));
      if (compiled) {
        where.push(`(${compiled.sql})`);
        params.push(...compiled.params);
      }
    }
    const limit = Math.min(args.limit ?? MAX_FEATURES_PER_REQUEST, MAX_FEATURES_PER_REQUEST);
    // Postgres allows 100 arguments per function call, two per column,
    // so one json_build_object failed on any table with more than 50
    // columns. Build jsonb in groups and concatenate them.
    const pairs = layer.columns
      .filter((c) => IDENTIFIER_RE.test(c.name))
      .map((c) => `'${c.name}', ${quoteIdent(c.name)}`);
    const groups: string[] = [];
    for (let i = 0; i < pairs.length; i += 50) {
      groups.push(`jsonb_build_object(${pairs.slice(i, i + 50).join(', ')})`);
    }
    const propertiesSql = groups.length > 0 ? groups.join(' || ') : "'{}'::jsonb";
    const geomExpr = needsReproject
      ? `ST_Transform(${quoteIdent(geomCol)}, 4326)`
      : quoteIdent(geomCol);
    const sql =
      `SELECT json_build_object(
         'type', 'Feature',
         'geometry', ST_AsGeoJSON(${geomExpr})::json,
         'properties', ${propertiesSql}
       ) AS feature
       FROM ${quoteIdent(schema)}.${quoteIdent(table)}` +
      (where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
      ` LIMIT $${params.length + 1}`;
    params.push(limit + 1);
    const pool = await this.getPool(serviceItemId, data);
    const client = await this.connectSaved(pool);
    try {
      await applyStatementTimeout(client, data.statementTimeoutMs);
      const res = await client.query<{ feature: unknown }>(sql, params);
      const truncated = res.rows.length > limit;
      const features = (truncated ? res.rows.slice(0, limit) : res.rows).map((r) => r.feature);
      return { type: 'FeatureCollection', features, truncated };
    } finally {
      client.release();
    }
  }

  /**
   * Test a connection without saving the service item. Used by
   * the create wizard's "Test connection" button so the author
   * gets a clean error before committing. On success also returns
   * a capped inventory of geometry tables in the default schema
   * so the wizard can preview what Save will register.
   */
  async testConnection(args: {
    /** Who is testing; every test counts against that person's limit. */
    userId?: string;
    host: string;
    port: number;
    database: string;
    role: string;
    password: string;
    defaultSchema?: string;
    sslMode?: PostgisSslMode;
  }): Promise<
    | {
        ok: true;
        /** The mode that connected; `prefer` resolves to `require` or
         *  `disable`. Save stores it so live reads connect the same way. */
        sslMode: Exclude<PostgisSslMode, 'prefer'>;
        postgisVersion: string;
        schema: string;
        tables: PostgisTablePreview[];
        tablesTruncated: boolean;
        tableCount: number;
      }
    | { ok: false; error: string }
  > {
    if (!args.host || !args.database || !args.role) {
      return { ok: false, error: 'host, database, and role are required' };
    }
    // Each test dials a host the person typed, so it is limited per
    // person here, whatever the request limits are set to.
    if (args.userId !== undefined) {
      const wait = testAttempts.take(args.userId);
      if (wait > 0) {
        throw new HttpException(
          `Too many connection tests. Wait ${wait} seconds and try again.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
    // The name that is checked is the name that is dialed.
    args = { ...args, host: normalizePostgisHost(args.host) };
    try {
      await assertPostgisHost(args.host);
      await assertNotPortalDatabase({ host: args.host, port: args.port, database: args.database });
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'That host is not allowed.',
      };
    }
    const schema = args.defaultSchema?.trim() || 'public';
    if (!IDENTIFIER_RE.test(schema)) {
      return {
        ok: false,
        error:
          `Invalid schema name "${schema}". Schemas must match ` + `[A-Za-z_][A-Za-z0-9_]{0,62}.`,
      };
    }
    const port = Number.isFinite(args.port) && args.port > 0 ? args.port : 5432;
    // `prefer` works as libpq's (and so QGIS's) default does: try TLS,
    // and only when the server has no SSL at all, connect in the clear.
    // Hosted databases such as Neon or Supabase refuse plaintext.
    const mode = args.sslMode ?? 'prefer';
    const tries: Array<Exclude<PostgisSslMode, 'prefer'>> =
      mode === 'prefer' ? ['require', 'disable'] : [mode];
    let result: Awaited<ReturnType<PostgisLiveService_['testConnection']>> = {
      ok: false,
      error: 'Could not connect.',
    };
    for (const sslMode of tries) {
      const outcome = await this.tryConnection(args, port, schema, sslMode);
      if (outcome.ok) return outcome;
      result = { ok: false, error: safeConnectionError(outcome.err) };
      if (!isSslUnsupported(outcome.err)) break;
    }
    return result;
  }

  private async tryConnection(
    args: { host: string; database: string; role: string; password: string },
    port: number,
    schema: string,
    sslMode: Exclude<PostgisSslMode, 'prefer'>,
  ) {
    const pool = new Pool({
      host: args.host,
      port,
      database: args.database,
      user: args.role,
      password: args.password,
      ssl: pgSslOption(sslMode),
      // The socket dials only an address that passed the host check.
      stream: postgisGuardedStream('new', args.host),
      max: 1,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 100,
    });
    // An idle client's late error must not crash the process.
    pool.on('error', () => undefined);
    try {
      const client = await this.connectSaved(pool);
      try {
        await client.query(`SET statement_timeout = 5000`);
        const res = await client.query<{ v: string }>(`SELECT postgis_lib_version() AS v`);
        const inventory = await listGeometryTablesPreview(
          client,
          schema,
          MAX_TEST_CONNECTION_TABLES,
        );
        return {
          ok: true as const,
          sslMode,
          postgisVersion: res.rows[0]?.v ?? 'unknown',
          schema,
          tables: inventory.tables,
          tablesTruncated: inventory.truncated,
          tableCount: inventory.total,
        };
      } finally {
        client.release();
      }
    } catch (err) {
      return { ok: false as const, err };
    } finally {
      await pool.end().catch(() => undefined);
    }
  }

  // ---- helpers ---------------------------------------------------------

  private async loadService(
    user: AuthUser,
    serviceItemId: string,
    opts: { edit?: boolean } = {},
  ) {
    const item = await this.prisma.item.findFirst({
      where: {
        id: serviceItemId,
        type: 'service',
        deletedAt: null,
      },
    });
    if (!item) throw new NotFoundException('Service item not found');
    // Visibility first: an item the caller cannot read answers like a
    // missing one, whatever its type.
    const shares = await this.prisma.itemShare.findMany({
      where: { itemId: serviceItemId },
    });
    if (!this.sharing.canRead(user, item, shares)) {
      throw new NotFoundException('Service item not found');
    }
    const data = item.data as { protocol?: string } | null;
    if (data?.protocol !== 'postgis_live') {
      throw new BadRequestException('This endpoint is only valid for postgis_live service items');
    }
    if (opts.edit && !this.sharing.canConfigure(user, item, shares)) {
      throw new ForbiddenException('Only the owner, an org admin or a manager can probe this service\'s database');
    }
    return item;
  }

  /**
   * Open a client on a saved connection. A host that is no longer
   * allowed says so, and what to do, instead of a generic failure.
   */
  private async connectSaved(pool: Pool) {
    try {
      return await pool.connect();
    } catch (err) {
      if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'EHOSTREFUSED') {
        throw new BadRequestException(SAVED_HOST_REFUSED);
      }
      throw err;
    }
  }

  /** Whether the database's own encoding is UTF8, read once per pool. */
  private async serverIsUtf8(itemId: string, data: PostgisLiveService): Promise<boolean> {
    const pool = await this.getPool(itemId, data);
    const known = this.encodings.get(pool);
    if (known !== undefined) return known;
    let utf8: boolean;
    try {
      const res = await pool.query<{ server_encoding: string }>('SHOW server_encoding');
      utf8 = (res.rows[0]?.server_encoding ?? 'UTF8').toUpperCase() === 'UTF8';
    } catch {
      // If it cannot be read, assume the safe, shorter list.
      utf8 = false;
    }
    this.encodings.set(pool, utf8);
    return utf8;
  }

  private async getPool(itemId: string, data: PostgisLiveService): Promise<Pool> {
    const stamp = await this.credentials.getCredentialMeta(itemId).catch(() => null);
    const key = JSON.stringify([
      data.host,
      data.port,
      data.database,
      data.role,
      data.sslMode ?? null,
      stamp ? new Date(stamp.updatedAt).getTime() : null,
    ]);
    // Checked on every use, so a connection saved earlier cannot reach the portal's own database either.
    await assertNotPortalDatabase(
      { host: data.host, port: data.port, database: data.database },
      undefined,
      undefined,
      'allow',
    );
    const existing = this.pools.get(itemId);
    if (existing && existing.key === key) return existing.pool;
    if (existing) await this.tearDownPool(itemId);
    const cred = await this.credentials.getCredentialForProxy(itemId).catch(() => null);
    if (!cred || cred.kind !== 'basic') {
      throw new ForbiddenException(
        'No password stored for this service. Re-save with the test-connection wizard.',
      );
    }
    const pool = new Pool({
      host: data.host,
      port: data.port,
      database: data.database,
      user: data.role,
      password: cred.password,
      // Connections saved before the SSL setting existed connected in
      // the clear and keep doing so.
      ssl: pgSslOption(data.sslMode),
      stream: postgisGuardedStream('saved', data.host),
      // Day comparisons read dates as text, so pin the text form (ISO) and
      // the zone (UTC) whatever the external database defaults to.
      options: '-c DateStyle=ISO -c TimeZone=UTC',
      max: 4,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
    });
    pool.on('error', (err) => {
      // Idle client errors are logged but don't propagate; the
      // next checkout will reopen the underlying connection.
      this.log.warn(`PG pool idle-client error: ${err.message}`);
    });
    this.pools.set(itemId, { key, pool });
    return pool;
  }

  /**
   * End a service item's pool. getPool calls it when the item's
   * connection settings or stored password changed. Best-effort;
   * failures are swallowed.
   */
  async tearDownPool(itemId: string): Promise<void> {
    const existing = this.pools.get(itemId);
    if (!existing) return;
    this.pools.delete(itemId);
    await existing.pool.end().catch(() => undefined);
  }
}

function quoteIdent(name: string): string {
  // SQL identifier quoting: wrap in double-quotes and escape any
  // embedded double-quote by doubling. IDENTIFIER_RE already
  // restricts the surface area, but we still quote for defense.
  return '"' + name.replace(/"/g, '""') + '"';
}

function splitTableName(name: string): [string, string] {
  const dot = name.indexOf('.');
  if (dot < 0) return ['public', name];
  return [name.slice(0, dot), name.slice(dot + 1)];
}

function isFiniteIn(n: unknown, min: number, max: number): boolean {
  return typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max;
}

/**
 * Bound and bind the statement timeout. The value lives in item JSON,
 * so it is not trusted as a number. `set_config` takes a text
 * parameter, which keeps it out of the SQL text.
 */
async function applyStatementTimeout(
  client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  raw: unknown,
): Promise<void> {
  await client.query(`SELECT set_config('statement_timeout', $1, false)`, [
    String(normalizeStatementTimeout(raw)),
  ]);
}

export function normalizeStatementTimeout(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number.NaN;
  if (!Number.isInteger(n)) return DEFAULT_STATEMENT_TIMEOUT_MS;
  if (n < MIN_STATEMENT_TIMEOUT_MS || n > MAX_STATEMENT_TIMEOUT_MS) {
    return DEFAULT_STATEMENT_TIMEOUT_MS;
  }
  return n;
}

/**
 * libpq-style SSL modes for a PostGIS connection. `prefer` is the
 * wizard default and is resolved at Save to the mode that connected.
 */
export type PostgisSslMode = 'prefer' | 'require' | 'verify-full' | 'disable';
export const POSTGIS_SSL_MODES: readonly PostgisSslMode[] = [
  'prefer',
  'require',
  'verify-full',
  'disable',
];

/**
 * node-postgres's `ssl` option for a mode. As in libpq, `require` (and
 * `prefer`) encrypt without checking the certificate; `verify-full`
 * checks the chain and the host name. No mode, as on connections saved
 * before the setting existed, means no TLS.
 */
export function pgSslOption(
  mode: PostgisSslMode | undefined,
): false | { rejectUnauthorized: boolean } {
  switch (mode) {
    case 'prefer':
    case 'require':
      // nosemgrep: problem-based-packs.insecure-transport.js-node.bypass-tls-verification.bypass-tls-verification -- libpq semantics for prefer/require: encrypt without verifying; verify-full verifies
      return { rejectUnauthorized: false };
    case 'verify-full':
      return { rejectUnauthorized: true };
    default:
      return false;
  }
}

/** node-postgres's error when the server answers the SSL request with "no". */
export function isSslUnsupported(err: unknown): boolean {
  return err instanceof Error && /does not support SSL/i.test(err.message);
}

const TLS_CERT_ERRORS = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const COULD_NOT_REACH =
  'Could not reach a PostGIS database at that host and port. Check the host, port, ' +
  'and that the database accepts connections from this portal.';

const SAVED_HOST_REFUSED =
  "This connection's host now points at an address the portal may not use (loopback, " +
  "link-local, this portal's own services, or one the operator has blocked). " +
  "Edit the connection and use the database's own address.";

/**
 * Tests of a new connection, counted per person: 6 a minute and 30 an
 * hour. In memory, per process.
 */
class AttemptLimiter {
  private readonly seen = new Map<string, number[]>();
  constructor(
    private readonly perMinute: number,
    private readonly perHour: number,
  ) {}

  /** 0 when allowed (and counted), else the seconds to wait. */
  take(key: string, now = Date.now()): number {
    const hour = (this.seen.get(key) ?? []).filter((t) => now - t < 3_600_000);
    const lastMinute = hour.filter((t) => now - t < 60_000);
    let wait = 0;
    if (lastMinute.length >= this.perMinute) {
      wait = Math.ceil((lastMinute[0]! + 60_000 - now) / 1000);
    } else if (hour.length >= this.perHour) {
      wait = Math.ceil((hour[0]! + 3_600_000 - now) / 1000);
    } else {
      hour.push(now);
    }
    if (hour.length === 0) this.seen.delete(key);
    else this.seen.set(key, hour);
    return wait;
  }
}
export const testAttempts = new AttemptLimiter(6, 30);

/**
 * A sentence a caller can see. The driver's own message can include
 * the server version, a file path, or the text of a query, so it
 * stays in the log and does not go out on the response.
 */
export function safeConnectionError(err: unknown): string {
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  const message =
    err && typeof err === 'object' && 'message' in err
      ? String((err as { message?: unknown }).message ?? '')
      : '';
  if (isSslUnsupported(err)) {
    return 'The server does not accept SSL connections. Set SSL to Prefer or Disable.';
  }
  if (code === '28000' && /insecure|ssl/i.test(message)) {
    return 'The database only accepts encrypted connections. Set SSL to Prefer or Require.';
  }
  if (TLS_CERT_ERRORS.has(code)) {
    return (
      "The server's SSL certificate could not be verified. Set SSL to " +
      'Require to encrypt without checking the certificate.'
    );
  }
  switch (code) {
    case '28P01':
    case '28000':
      return 'The database rejected that role or password.';
    case '3D000':
      return 'That database does not exist.';
    case '42883':
      return 'That database does not have PostGIS available.';
    case 'EHOSTREFUSED':
      return 'That host is not allowed.';
    case 'ESTACKPENDING':
      return "Checking this portal's own addresses. Try again in a moment.";
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return 'That host could not be resolved.';
    default:
      // Refused, timed out, or answered by something that is not a
      // PostGIS database all read the same, so a test cannot tell
      // which ports of a network are open. The role, password and
      // database messages above come only from a server that answered
      // as PostgreSQL.
      return COULD_NOT_REACH;
  }
}

/**
 * #158 Phase 1.5: compile a MapLayerFilter into a parameterized
 * SQL fragment.
 *
 *   - `clauses` are ANDed or ORed by `combinator` ('all' / 'any').
 *   - Field names get quoted-identifier treatment after a strict
 *     identifier-regex check AND a membership check against the
 *     `allowed` column inventory: a clause referencing a column
 *     the layer doesn't expose is rejected. This is the column-
 *     existence guarantee that keeps an author from snooping into
 *     a sibling table by typo.
 *   - User-supplied values ALWAYS go through `$N` placeholders.
 *     The function never inlines string values into the SQL.
 *   - Numeric comparison ops cast the placeholder via `::numeric`
 *     so a string column compared with `> 5` still compiles.
 *   - Returns null when no clauses are present (filter exists but
 *     is empty), so the caller can skip the AND seamlessly.
 *
 * `paramOffset` is the count of params already in the outer
 * query so placeholders pick up after those. Returns the SQL +
 * the params to append to the outer query's param array.
 */
export function compileFilter(
  filter: MapLayerFilter,
  allowed: Set<string>,
  paramOffset: number,
  /** False for a database whose encoding is not UTF8: accent-insensitive equals keeps the shorter letter list. */
  utf8 = true,
): { sql: string; params: unknown[] } | null {
  if (!filter || !Array.isArray(filter.clauses) || filter.clauses.length === 0) {
    return null;
  }
  const params: unknown[] = [];
  const fragments: string[] = [];
  for (const clause of filter.clauses) {
    const compiled = compileFilterClause(clause, allowed, paramOffset + params.length, utf8);
    if (!compiled) continue;
    fragments.push(`(${compiled.sql})`);
    params.push(...compiled.params);
  }
  if (fragments.length === 0) return null;
  const join = filter.combinator === 'any' ? ' OR ' : ' AND ';
  return { sql: fragments.join(join), params };
}

function compileFilterClause(
  clause: MapLayerFilterClause,
  allowed: Set<string>,
  paramOffset: number,
  utf8 = true,
): { sql: string; params: unknown[] } | null {
  if (!clause || typeof clause !== 'object') {
    throw new BadRequestException('Each filter clause must be an object');
  }
  if (typeof clause.field !== 'string' || !IDENTIFIER_RE.test(clause.field)) return null;
  if (!allowed.has(clause.field)) {
    throw new BadRequestException(
      `Filter field "${clause.field}" is not a known column on this layer`,
    );
  }
  const col = quoteIdent(clause.field);
  const params: unknown[] = [];
  switch (clause.op) {
    case 'is-null':
      return { sql: `${col} IS NULL`, params };
    case 'is-not-null':
      return { sql: `${col} IS NOT NULL`, params };
    case '==':
    case '!=': {
      const v: unknown = clause.value;
      if (v !== null && typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
        throw new BadRequestException('A filter value must be text, a number or true/false');
      }
      params.push(v);
      const ph = `$${paramOffset + params.length}`;
      const sqlOp = clause.op === '==' ? '=' : '<>';
      return { sql: `${col} ${sqlOp} ${ph}`, params };
    }
    case '>':
    case '>=':
    case '<':
    case '<=': {
      // A value that starts with a real calendar day compares by day
      // (#852, #950), as the map and the portal's own layers do: the
      // first ten characters of the column's text against the day. A
      // date or timestamp column casts to ISO text, so it works the
      // same as a text column that holds dates. A number never looks
      // like a day, so numeric clauses keep their meaning.
      const day = filterDateDay(clause.value);
      if (day !== null) {
        params.push(day);
        const ph = `$${paramOffset + params.length}`;
        return {
          sql: `(CASE WHEN (${col})::text ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN left((${col})::text, 10) END) ${clause.op} ${ph}::text`,
          params,
        };
      }
      const n = Number(clause.value);
      if (!Number.isFinite(n)) return null;
      params.push(n);
      const ph = `$${paramOffset + params.length}`;
      // Cast the column to numeric so a JSONB / text column whose
      // values parse as numbers still compares correctly. PostGIS
      // tables typically have native typed columns where this is
      // a no-op.
      return { sql: `(${col})::numeric ${clause.op} ${ph}::numeric`, params };
    }
    case 'contains': {
      if (typeof clause.value !== 'string') {
        throw new BadRequestException('A "contains" filter needs a text value');
      }
      // ILIKE with %-escaped value; client-supplied %s + _s are
      // escaped so the user can't broaden the match accidentally.
      const escaped = clause.value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
      params.push(`%${escaped}%`);
      const ph = `$${paramOffset + params.length}`;
      return { sql: `(${col})::text ILIKE ${ph}`, params };
    }
    case 'equals-loose': {
      params.push(looseText(String(clause.value)));
      const ph = `$${paramOffset + params.length}`;
      return {
        sql: `(${looseSqlExpr(`(${col})::text`, { utf8 })} = ${ph})`,
        params,
      };
    }
    case 'not-contains': {
      if (typeof clause.value !== 'string') {
        throw new BadRequestException('A "not-contains" filter needs a text value');
      }
      const escaped = clause.value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
      params.push(`%${escaped}%`);
      const ph = `$${paramOffset + params.length}`;
      return { sql: `((${col})::text IS NULL OR (${col})::text NOT ILIKE ${ph})`, params };
    }
    default:
      return null;
  }
}
