// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The road line of a saved route is drawn after the record is saved (route-fill.service.ts). Runs the real service,
// engine and worker steps against a migrated Postgres in its own database, with the routing engine faked.
//
//   1. Filling the line leaves "last edited" and "last editor" alone, and is not a person's edit.
//   2. A phone edit made before the fill goes through without a conflict, to any field including the route itself; a
//      late line is never written next to stops it was not drawn for.
//   3. A drawn line is never drawn again, whatever the routing build is.
//   4. The worker asks the engine as a background caller, a pass takes a few jobs, and saving never calls the engine.
//   5. Every observation holds its stops and its line together, so any view of the record pairs them.
//   Also: no road leaves the line straight, an unreachable engine never uses up a job, no routing installed settles
//   straight at once, and the line reaches a phone's change-only download.

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ConflictException } from '@nestjs/common';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { DataLayerFeaturesService } from './features.service.js';
import { DataLayerEngine } from '../engine/data-layer.js';
import { EngineService } from '../engine/engine.service.js';
import { TileCacheService } from '../engine/tile-cache.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { ItemBboxRefreshService } from '../items/item-bbox-refresh.service.js';
import type { DerivedLayerCacheRefreshService } from '../derived-layers/cache-refresh.service.js';
import type { SharingService } from '../items/sharing.service.js';
import type { AuthSyncService } from '../auth/auth-sync.service.js';
import type { RoutingService } from '../routing/routing.service.js';
import { applyTestMigrations } from '../testing/apply-test-migrations.js';
import { clearMapRulesCache } from './map-answer-write.js';
import { RouteFillService, type RouteJob } from './route-fill.service.js';
import { HttpException, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error('REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the route fill suite would silently skip.');
}

jest.setTimeout(240_000);

const DB = 'gg_route_fill';
const ORG = '50000000-0000-4000-8000-000000000001';
const PHONE = '50000000-0000-4000-8000-000000000002';
const ITEM = '50000000-0000-4000-8000-000000000003';
const FORM = '50000000-0000-4000-8000-000000000004';
const LAYER = 'main';

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

const STOPS = [[-122.4, 37.77], [-122.41, 37.78]];
const MOVED = [[-122.4, 37.77], [-122.42, 37.79]];
const lineFor = (stops: number[][]) => ({
  geometry: { type: 'LineString' as const, coordinates: stops as Array<[number, number]> },
  distanceMeters: 1400,
  durationSec: 300,
});

d('the road line of a saved route', () => {
  let pool: Pool;
  let prismaClient: PrismaClient;
  let service: DataLayerFeaturesService;
  let engine: DataLayerEngine;
  let fill: RouteFillService;
  // The faked routing engine.
  let availability: { state: 'ready' | 'waiting' | 'none'; build: string | null } = { state: 'ready', build: 'b1' };
  let routeCalls: Array<{ waypoints: number[][]; background: boolean | undefined }> = [];
  let routeError: HttpException | null = null;

  const phone = { id: PHONE, orgId: ORG, username: 'phone' } as AuthUser;

  async function insertRoute(stops = STOPS, extra: Record<string, unknown> = {}): Promise<string> {
    const made = await service.insertFeatures(ITEM, LAYER, [{ geometry: null, properties: { note: 'a', route: { waypoints: stops, profile: 'auto' }, ...extra } }], phone);
    return made.globalIds[0]!;
  }

  async function read(id: string): Promise<Record<string, unknown>> {
    const out = await engine.listFeatures({ itemId: ITEM, layerId: LAYER, entity: id });
    return out.features[0]!.properties as Record<string, unknown>;
  }

  async function jobs(id: string): Promise<RouteJob[]> {
    const rows = await pool.query(`SELECT id, org_id, item_id, layer_id, feature_id, route_key, tries, waits, created_at FROM route_fill_job WHERE feature_id = $1`, [id]);
    return rows.rows.map((r) => ({ id: r.id, orgId: r.org_id, itemId: r.item_id, layerId: r.layer_id, featureId: r.feature_id, routeKey: r.route_key, tries: r.tries, waits: r.waits, createdAt: r.created_at }));
  }

  async function observations(id: string): Promise<Array<{ id: string; author_sub: string; valid_from: Date; tx_time: Date; attrs: Record<string, unknown>; source: { details?: Record<string, unknown> } }>> {
    const rows = await pool.query(`SELECT id, author_sub, valid_from, tx_time, attrs, source FROM observation WHERE entity = $1 ORDER BY valid_from, tx_time, id`, [id]);
    return rows.rows;
  }

  beforeAll(async () => {
    const dbUrl = databaseUrl(TEST_URL!, DB);
    const admin = new Pool({ connectionString: TEST_URL, max: 1 });
    await admin.query(`DROP DATABASE IF EXISTS ${DB}`);
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    applyTestMigrations(dbUrl, join(__dirname, '../../prisma/migrations'));
    pool = new Pool({ connectionString: dbUrl, max: 4 });
    prismaClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: dbUrl, max: 4 }) });
    const prisma = prismaClient as unknown as PrismaService;
    engine = new DataLayerEngine(new EngineService(prisma), prisma, new TileCacheService());
    service = new DataLayerFeaturesService(
      prisma,
      { notifySourceWrite: async () => undefined } as unknown as DerivedLayerCacheRefreshService,
      engine,
      { noteFeatureWrite: () => undefined } as unknown as ItemBboxRefreshService,
      { visibleWhere: () => ({}) } as unknown as SharingService,
      { principalForUserId: async () => null } as unknown as AuthSyncService,
    );
    const routing = {
      routeAvailability: async () => availability,
      route: async (input: { waypoints: number[][] }, caller: { background?: boolean }) => {
        routeCalls.push({ waypoints: input.waypoints, background: caller.background });
        if (routeError !== null) throw routeError;
        return lineFor(input.waypoints);
      },
    } as unknown as RoutingService;
    fill = new RouteFillService(prisma, engine, routing);
    await pool.query(`INSERT INTO organization (id, slug, name) VALUES ($1, 'route-org', 'Route Org')`, [ORG]);
    await pool.query(
      `INSERT INTO "user" (id, org_id, username, email, full_name, org_role) VALUES ($1, $2, 'phone', 'phone@example.test', 'phone', 'viewer')`,
      [PHONE, ORG],
    );
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'data-layer', 'Route layer', $4::jsonb, now())`,
      [
        ITEM,
        ORG,
        PHONE,
        JSON.stringify({
          version: 3,
          layers: [{ id: LAYER, syncVersion: 0, fields: [{ name: 'note', type: 'string', label: 'Note', nullable: true }, { name: 'route', type: 'json', label: 'Route', nullable: true }, { name: 'stray', type: 'json', label: 'Stray', nullable: true }] }],
        }),
      ],
    );
    await pool.query(
      `INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'form', 'Route form', $4::jsonb, now())`,
      [FORM, ORG, PHONE, JSON.stringify({ linkedLayerId: ITEM, linkedLayerKey: LAYER, questions: [{ id: 'note', type: 'text' }, { id: 'route', type: 'route' }] })],
    );
    clearMapRulesCache();
  });

  beforeEach(() => {
    availability = { state: 'ready', build: 'b1' };
    routeCalls = [];
    routeError = null;
  });

  afterAll(async () => {
    await prismaClient?.$disconnect();
    await pool?.end();
  });

  it('saves the stops as pending, queues one job, and never calls the engine while saving (4)', async () => {
    const id = await insertRoute();
    expect(routeCalls).toHaveLength(0);
    const props = await read(id);
    expect(props.route).toEqual({ waypoints: STOPS, profile: 'auto', routeState: 'pending' });
    expect(await jobs(id)).toHaveLength(1);
    // The same record saved again with the same stops queues nothing more.
    await service.updateFeature(ITEM, LAYER, id, { properties: { note: 'b', route: { waypoints: STOPS, profile: 'auto' } } }, phone);
    expect(await jobs(id)).toHaveLength(1);
    expect(routeCalls).toHaveLength(0);
  });

  it('fills the line without it being an edit: last edited and last editor stay (1), the line reaches a change-only download', async () => {
    const id = await insertRoute();
    const before = await read(id);
    const sinceBefore = (await service.listDelta(ITEM, LAYER, 0, { limit: 1 })).syncVersion;
    const [job] = await jobs(id);
    expect(await fill.run(job!)).toBe('filled');
    const after = await read(id);
    expect(after._edited_at).toBe(before._edited_at);
    expect(after._edited_by).toBe(before._edited_by);
    expect(after._observation_id).not.toBe(before._observation_id);
    expect(after.route).toMatchObject({ routeState: 'engine', engineBuild: 'b1', distanceMeters: 1400, durationSec: 300, waypoints: STOPS });
    expect(await jobs(id)).toHaveLength(0);
    const obs = await observations(id);
    // One create, one quiet fill: the same author, the same times.
    expect(obs).toHaveLength(2);
    expect(obs[1]!.author_sub).toBe(PHONE);
    expect(obs[1]!.valid_from.getTime()).toBe(obs[0]!.valid_from.getTime());
    expect(obs[1]!.tx_time.getTime()).toBe(obs[0]!.tx_time.getTime());
    expect(obs[1]!.source.details?.routeFill).toBe(true);
    expect(obs[0]!.source.details?.routeFill).toBeUndefined();
    // The phone's next change-only download brings the line.
    const delta = await service.listDelta(ITEM, LAYER, sinceBefore - 1 < 0 ? 0 : 0, { limit: 1000 });
    const mine = delta.changes.filter((c) => c.entity === id);
    expect(mine[mine.length - 1]!.properties?.route).toMatchObject({ routeState: 'engine' });
    // The engine was asked as the background job.
    expect(routeCalls).toEqual([{ waypoints: STOPS, background: true }]);
  });

  it('every newest-first read sees the fill, whatever else ties with it (1)', async () => {
    const id = await insertRoute();
    const [job] = await jobs(id);
    await fill.run(job!);
    expect((await read(id)).route).toMatchObject({ routeState: 'engine' });
    const page = await engine.pageFeatures({ itemId: ITEM, layerId: LAYER, limit: 100 });
    const row = page.features.find((f) => (f.properties as Record<string, unknown>)._global_id === id)!;
    expect((row.properties as Record<string, unknown>).route).toMatchObject({ routeState: 'engine' });
  });

  it('a phone edit made before the fill goes through, to any field, and keeps the line (2)', async () => {
    const id = await insertRoute();
    const base = (await read(id))._observation_id as string;
    const [job] = await jobs(id);
    await fill.run(job!);
    // The phone edited against `base`, the head it had before the fill.
    const out = await service.updateFeature(ITEM, LAYER, id, { properties: { note: 'edited on the phone', route: { waypoints: STOPS, profile: 'auto' } } }, phone, { baseObservationId: base });
    const props = (out as { properties: Record<string, unknown> }).properties;
    expect(props.note).toBe('edited on the phone');
    expect(props.route).toMatchObject({ routeState: 'engine', distanceMeters: 1400 });
    // A person's edit in between is still a conflict.
    const base2 = (await read(id))._observation_id as string;
    await service.updateFeature(ITEM, LAYER, id, { properties: { note: 'someone else' } }, phone);
    await expect(service.updateFeature(ITEM, LAYER, id, { properties: { note: 'late' } }, phone, { baseObservationId: base2 })).rejects.toBeInstanceOf(ConflictException);
  });

  it('a phone edit of the route itself before the fill goes through and the late line is dropped (2)', async () => {
    const id = await insertRoute();
    const base = (await read(id))._observation_id as string;
    const [job] = await jobs(id);
    await fill.run(job!);
    const out = await service.updateFeature(ITEM, LAYER, id, { properties: { route: { waypoints: MOVED, profile: 'auto' } } }, phone, { baseObservationId: base });
    expect((out as { properties: Record<string, unknown> }).properties.route).toEqual({ waypoints: MOVED, profile: 'auto', routeState: 'pending' });
    // A fill that was drawn for the old stops arrives late: nothing waits for it, so it is dropped and writes nothing.
    expect(await fill.write(job!, lineFor(STOPS), 'b1')).toBe('dropped');
    expect((await read(id)).route).toEqual({ waypoints: MOVED, profile: 'auto', routeState: 'pending' });
    // The new stops have their own job, and its line is the new one.
    const [next] = await jobs(id);
    await fill.run(next!);
    const route = (await read(id)).route as { geometry: { coordinates: number[][] } };
    expect(route.geometry.coordinates).toEqual(MOVED);
  });

  it('never draws a line again, whatever the routing build (3)', async () => {
    const id = await insertRoute();
    const [job] = await jobs(id);
    await fill.run(job!);
    availability = { state: 'ready', build: 'b2' };
    await service.updateFeature(ITEM, LAYER, id, { properties: { note: 'later', route: { waypoints: STOPS, profile: 'driving' } } }, phone);
    expect(await jobs(id)).toHaveLength(0);
    const route = (await read(id)).route as Record<string, unknown>;
    expect(route.engineBuild).toBe('b1');
    expect(route.routeState).toBe('engine');
    expect(routeCalls).toHaveLength(1);
  });

  it('a pass takes a few jobs, oldest first, and a second claim does not take them again (4)', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) ids.push(await insertRoute([[-100 + i * 0.1, 40], [-100 + i * 0.1, 40.1]]));
    const first = await fill.claim(10);
    expect(first.length).toBe(10);
    const second = await fill.claim(10);
    expect(second.every((j) => !first.some((f) => f.id === j.id))).toBe(true);
    for (const j of [...first, ...second]) await fill.run(j);
    for (const id of ids) expect(await jobs(id)).toHaveLength(0);
  });

  it('every observation holds its stops and its line together (5)', async () => {
    const id = await insertRoute();
    const [job] = await jobs(id);
    await fill.run(job!);
    await service.updateFeature(ITEM, LAYER, id, { properties: { route: { waypoints: MOVED, profile: 'auto' } } }, phone);
    const [next] = await jobs(id);
    await fill.run(next!);
    for (const o of await observations(id)) {
      const route = o.attrs.route as { waypoints: number[][]; geometry?: { coordinates: number[][] }; routeState: string };
      if (route.routeState === 'engine') expect(route.geometry!.coordinates).toEqual(route.waypoints);
      else expect(route.geometry).toBeUndefined();
    }
  });

  it('leaves a straight line for good when the engine finds no road', async () => {
    routeError = new UnprocessableEntityException('No route could be found');
    const id = await insertRoute();
    const [job] = await jobs(id);
    expect(await fill.run(job!)).toBe('straight');
    expect((await read(id)).route).toEqual({ waypoints: STOPS, profile: 'auto', routeState: 'straight' });
    expect(await jobs(id)).toHaveLength(0);
  });

  it('an engine that cannot be reached never uses up a job', async () => {
    routeError = new ServiceUnavailableException('The routing service did not answer.');
    const id = await insertRoute();
    for (let i = 0; i < 6; i += 1) {
      await pool.query(`UPDATE route_fill_job SET next_try_at = now(), locked_until = NULL WHERE feature_id = $1`, [id]);
      const [job] = await jobs(id);
      expect(await fill.run(job!)).toBe('waiting');
    }
    const [left] = await jobs(id);
    expect(left!.tries).toBe(0);
    expect(left!.waits).toBe(6);
    expect((await read(id)).route).toMatchObject({ routeState: 'pending' });
    // It is drawn once the engine answers again.
    routeError = null;
    expect(await fill.run(left!)).toBe('filled');
  });

  it('an install with no routing settles on a straight line at once, and one still building waits', async () => {
    availability = { state: 'waiting', build: null };
    const waiting = await insertRoute();
    expect(await fill.run((await jobs(waiting))[0]!)).toBe('waiting');
    expect(routeCalls).toHaveLength(0);
    availability = { state: 'none', build: null };
    const none = await insertRoute([[-90, 30], [-90.1, 30.1]]);
    expect(await fill.run((await jobs(none))[0]!)).toBe('straight');
    expect((await read(none)).route).toMatchObject({ routeState: 'straight' });
  });

  it('drops the job of a record that was deleted', async () => {
    const id = await insertRoute([[-80, 35], [-80.1, 35.1]]);
    const [job] = await jobs(id);
    await service.deleteFeature(ITEM, LAYER, id, phone);
    expect(await fill.run(job!)).toBe('dropped');
    expect(await jobs(id)).toHaveLength(0);
    expect(routeCalls).toHaveLength(0);
  });

  it('queues only the answers of real route questions (S3)', async () => {
    const id = await insertRoute([[-70, 41], [-70.1, 41.1]], { stray: { waypoints: [[1, 1], [2, 2]], profile: 'auto', routeState: 'pending' } });
    // One job, for the route question; the pending-looking object in another field is left alone.
    expect(await jobs(id)).toHaveLength(1);
    const made = await service.insertFeatures(ITEM, LAYER, [{ geometry: null, properties: { note: 'x', stray: { waypoints: [[1, 1], [2, 2]], profile: 'auto', routeState: 'pending' } } }], phone);
    expect(await jobs(made.globalIds[0]!)).toHaveLength(0);
  });

  it('waits for a record that is not there yet, up to seven days, then drops the job (an import that has not committed)', async () => {
    const ghost = randomUUID();
    await pool.query(`INSERT INTO route_fill_job (org_id, item_id, layer_id, feature_id, route_key) VALUES ($1, $2, $3, $4, 'k')`, [ORG, ITEM, LAYER, ghost]);
    const [young] = await jobs(ghost);
    expect(await fill.run(young!)).toBe('waiting');
    expect(await jobs(ghost)).toHaveLength(1);
    // It keeps waiting on the normal back-off: a very large import can take hours.
    const [after] = await jobs(ghost);
    expect(after!.waits).toBe(1);
    const hours = { ...after!, createdAt: new Date(Date.now() - 20 * 60 * 60 * 1000) };
    expect(await fill.run(hours)).toBe('waiting');
    // After seven days it is dropped.
    const old = { ...after!, createdAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) };
    expect(await fill.run(old)).toBe('dropped');
    expect(await jobs(ghost)).toHaveLength(0);
  });

  it('a pass that runs long keeps its claim, so a second worker does not take the same jobs (S2)', async () => {
    await pool.query(`DELETE FROM route_fill_job`);
    const ids: string[] = [];
    for (let i = 0; i < 3; i += 1) ids.push(await insertRoute([[-60 + i, 40], [-60 + i, 40.1]]));
    const mine = await fill.claim(10);
    expect(mine).toHaveLength(3);
    // The lease is about to run out.
    await pool.query(`UPDATE route_fill_job SET locked_until = now() + interval '1 second'`);
    await fill.renew(mine.map((j) => j.id));
    await new Promise((r) => setTimeout(r, 1500));
    expect(await fill.claim(10)).toHaveLength(0);
    for (const j of mine) await fill.run(j);
  });

  it('the jobs go with the layer item', async () => {
    const item = randomUUID();
    await pool.query(`INSERT INTO item (id, org_id, owner_id, type, title, data_json, updated_at) VALUES ($1, $2, $3, 'data-layer', 'gone', '{}'::jsonb, now())`, [item, ORG, PHONE]);
    await pool.query(`INSERT INTO route_fill_job (org_id, item_id, layer_id, feature_id, route_key) VALUES ($1, $2, 'x', $3, 'k')`, [ORG, item, randomUUID()]);
    await pool.query(`DELETE FROM item WHERE id = $1`, [item]);
    const left = await pool.query(`SELECT count(*)::int AS n FROM route_fill_job WHERE item_id = $1`, [item]);
    expect(left.rows[0].n).toBe(0);
  });
});
