// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Shutdown order against a real Nest app and real Postgres. A request
 * is held in a slow write while the app is told to close. The request
 * must still finish, the bounding box its write queued must be saved,
 * and the close must return well inside Docker's 10 second stop limit.
 *
 * It fails when the database pool is ended before the HTTP server has
 * finished its requests and before the bbox drain, which was the order
 * until PrismaService moved its disconnect to the shutdown hook.
 *
 * Runs in its own throwaway database with a minimal copy of the item
 * columns the refresh touches. (A schema would not do: Prisma's model
 * queries name the schema themselves, so they would not see it.)
 * Skipped unless TEST_DATABASE_URL is set.
 */
import { randomUUID } from 'node:crypto';

import { Controller, Inject, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Client as PgClient } from 'pg';

import { DataLayerTablesService } from '../data-layer/tables.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ItemBboxRefreshService } from './item-bbox-refresh.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the shutdown order '
    + 'pg suite would silently skip.',
  );
}

jest.setTimeout(60_000);

const ITEM = randomUUID();

/** Set by the test; the handler calls it when it is running. */
const probe: { started: () => void } = { started: () => undefined };

@Controller()
class SlowWriteController {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ItemBboxRefreshService) private readonly bbox: ItemBboxRefreshService,
  ) {}

  /** A write that takes a while, queues a bbox update, then reads again. */
  @Post('slow-write')
  async slowWrite(): Promise<{ ok: true }> {
    probe.started();
    await this.prisma.$queryRaw`SELECT pg_sleep(1.5)::text AS slept`;
    this.bbox.noteFeatureWrite(ITEM, {
      kind: 'insert',
      geometries: [{ type: 'Point', coordinates: [30, 5] }],
    });
    // The first write flushes at once; this one waits out the 60 second
    // window and only a shutdown drain saves it.
    this.bbox.noteFeatureWrite(ITEM, {
      kind: 'insert',
      geometries: [{ type: 'Point', coordinates: [40, 5] }],
    });
    // Database calls after the point where the old order had already
    // ended the pool.
    await this.prisma.$queryRaw`SELECT pg_sleep(0.5)::text AS slept`;
    await this.prisma.$queryRaw`SELECT 1`;
    return { ok: true };
  }
}

d('shutdown order against Postgres', () => {
  const dbName = `gg_shutdown_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  let server: PgClient;
  let admin: PgClient;
  const savedUrl = process.env.DATABASE_URL;

  beforeAll(async () => {
    server = new PgClient({ connectionString: TEST_URL });
    await server.connect();
    await server.query(`CREATE DATABASE ${dbName}`);
    const url = new URL(TEST_URL!);
    url.pathname = `/${dbName}`;
    admin = new PgClient({ connectionString: url.toString() });
    await admin.connect();
    await admin.query(`CREATE TYPE "ItemType" AS ENUM ('map', 'data-layer', 'web-app', 'editor')`);
    await admin.query(`CREATE TYPE "ItemAccess" AS ENUM ('private', 'org', 'public')`);
    await admin.query(`
      CREATE TABLE item (
        id uuid PRIMARY KEY,
        org_id uuid NOT NULL,
        type "ItemType" NOT NULL,
        access "ItemAccess" NOT NULL DEFAULT 'private',
        data_json jsonb NOT NULL DEFAULT '{}',
        bbox double precision[] NOT NULL DEFAULT '{}',
        deleted_at timestamptz,
        updated_at timestamp(3) NOT NULL
      )
    `);
    await admin.query(
      `INSERT INTO item (id, org_id, type, bbox, updated_at)
       VALUES ($1, $2, 'data-layer', '{0,0,10,10}', '2026-07-01 12:00:00')`,
      [ITEM, randomUUID()],
    );
    process.env.DATABASE_URL = url.toString();
  });

  afterAll(async () => {
    if (savedUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = savedUrl;
    await admin?.end();
    await server?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await server?.end();
  });

  it('finishes a running request and saves the queued bbox before the database closes', async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SlowWriteController],
      providers: [
        PrismaService,
        ItemBboxRefreshService,
        {
          provide: DataLayerTablesService,
          useValue: { aggregateBbox: async () => null },
        },
      ],
    }).compile();
    const app = moduleRef.createNestApplication({ logger: ['warn', 'error'] });
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as { port: number };

    // The item table is locked, so the bbox flush the request queues is
    // still waiting for it when the request finishes.
    const locker = new PgClient({ connectionString: process.env.DATABASE_URL });
    await locker.connect();
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE item IN ACCESS EXCLUSIVE MODE');

    const handlerRunning = new Promise<void>((resolve) => {
      probe.started = resolve;
    });
    const request = fetch(`http://127.0.0.1:${port}/slow-write`, { method: 'POST' });
    // The handler is running (it is about to sleep in the database).
    await handlerRunning;

    const startedClosing = Date.now();
    const closing = app.close();
    const response = await request;
    // The request is done; the flush it queued is still blocked until now.
    await locker.query('ROLLBACK');
    await locker.end();
    await closing;
    const closeMs = Date.now() - startedClosing;

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ ok: true });
    // Closing waited for the request, then drained, and stayed inside
    // Docker's 10 second stop limit.
    expect(closeMs).toBeLessThan(8000);

    // Nothing is left connected: the pool was ended last, and nothing
    // reconnected after it.
    // The server drops closed connections a moment after the client
    // ends them, so poll for a few seconds.
    const mine = (await admin.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    const open = { rows: [{ n: -1 }] };
    for (let i = 0; i < 50; i++) {
      open.rows = (
        await server.query(
          'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> $2',
          [dbName, mine],
        )
      ).rows;
      if (open.rows[0]!.n === 0) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(open.rows[0]!.n).toBe(0);

    const saved = await admin.query(`SELECT bbox FROM item WHERE id = $1`, [ITEM]);
    expect(saved.rows[0].bbox).toEqual([0, 0, 40, 10]);
  });
});
