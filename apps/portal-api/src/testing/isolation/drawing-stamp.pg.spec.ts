// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The live markup room's quick saved-at read, on a real Postgres in both
// tenancy modes (multi with the database lock on). A mock cannot catch a
// wrong column name or a row-level-security refusal, and either one would
// make the read fail quietly and every look fall back to the full read.
//
//   * setStamp returns the stored saved-at stamp of the set, and null for
//     a set that does not exist;
//   * an idle look in a live room reads only the stamp: it never reads
//     the whole set, and the stamp read does not fail (nothing logged);
//   * a look after another room's save reads the set once and takes the
//     change in;
//   * the stamp read runs inside the caller's tenant context, so it adds
//     no query without one.

import { DrawingsService } from '../../items/drawings.service.js';
import { DrawingsCollabService } from '../../realtime/drawings-collab.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { runInTenantContext, tenantContextForCaller } from '../../common/tenant-context.js';
import type { AuthUser } from '../../auth/auth-sync.service.js';
import { startSuite, stopSuite, type SuiteState } from './suite.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const d = TEST_URL ? describe : describe.skip;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the drawing stamp suite would silently skip.',
  );
}

jest.setTimeout(300_000);

for (const mode of ['single', 'multi'] as const) {
  d(`drawing set stamp, ${mode} mode`, () => {
    let state: SuiteState;

    beforeAll(async () => {
      state = await startSuite(mode, TEST_URL!);
    });
    afterAll(async () => {
      await stopSuite(state, TEST_URL!, mode);
    });

    function callerOf(): AuthUser {
      const org = state.fx.A;
      const u = org.users.admin;
      return {
        id: u.id,
        orgId: org.orgId,
        orgSlug: org.slug,
        username: u.username,
        email: `${u.username}@example.test`,
        orgRole: 'admin',
        groupIds: [],
        capabilities: new Set(),
      } as unknown as AuthUser;
    }

    it('returns the stored stamp, and null for a set that is not there', async () => {
      const drawings = state.app.app.get(DrawingsService);
      const prisma = state.app.app.get(PrismaService);
      const org = state.fx.A;
      const mapId = org.items['map:private']!;
      const setId = org.drawingId!;
      const user = callerOf();
      const ctx = tenantContextForCaller(user);

      const stamp = await runInTenantContext(ctx, () => drawings.setStamp(mapId, setId));
      const truth = await state.pool.query(
        `SELECT jsonb_path_query_first(data_json, '$.drawings[*] ? (@.id == $id).updatedAt',
                                       jsonb_build_object('id', $2::text)) #>> '{}' AS s
           FROM item WHERE id = $1::uuid`,
        [mapId, setId],
      );
      expect(typeof stamp).toBe('string');
      expect(stamp).toBe(truth.rows[0].s);
      expect(await runInTenantContext(ctx, () => drawings.setStamp(mapId, 'no-such-set'))).toBeNull();

      if (mode === 'multi') {
        // Another organization's context cannot read this map's stamp.
        const other = tenantContextForCaller({ id: state.fx.B.users.admin.id, orgId: state.fx.B.orgId });
        expect(await runInTenantContext(other, () => drawings.setStamp(mapId, setId))).toBeNull();
      }
      void prisma;
    });

    it('an idle look in a live room reads the stamp only, and a look after a change reads the set once', async () => {
      const drawings = state.app.app.get(DrawingsService);
      const collab = state.app.app.get(DrawingsCollabService);
      const org = state.fx.A;
      const mapId = org.items['map:private']!;
      const setId = org.drawingId!;
      const user = callerOf();
      const ctx = tenantContextForCaller(user);
      const priv = collab as unknown as {
        rooms: Map<string, unknown>;
        syncFromStore: (r: unknown) => Promise<void>;
        stampFailureLogged: boolean;
        leave: (m: string, s: string, c: string) => void;
      };

      const sent: unknown[] = [];
      const joined = await runInTenantContext(ctx, async () => {
        const t = await collab.mintTicket(user, mapId, setId);
        const rec = await collab.consumeTicket(t.ticket, mapId, setId);
        await collab.join(rec, (m) => sent.push(m));
        return rec;
      });
      try {
        const room = priv.rooms.get(`${mapId}:${setId}`)!;
        expect(room).toBeDefined();
        const list = jest.spyOn(drawings, 'list');
        await priv.syncFromStore(room);
        await priv.syncFromStore(room);
        expect(list).not.toHaveBeenCalled();
        // The stamp read did not fail (a failure is logged once, and the look falls back).
        expect(priv.stampFailureLogged).toBe(false);

        // Another writer saves a change: the next look reads the set once.
        await runInTenantContext(ctx, () =>
          drawings.update({ kind: 'user', user }, mapId, setId, {
            featureChanges: {
              upsert: [
                {
                  id: 'stamp-test-pin',
                  kind: 'pin',
                  geometry: { type: 'Point', coordinates: [1, 1] },
                  createdAt: '2026-12-31T00:00:00.000Z',
                  updatedAt: '2026-12-31T00:00:00.000Z',
                } as never,
              ],
              removeIds: [],
            },
          }),
        );
        await priv.syncFromStore(room);
        expect(list).toHaveBeenCalledTimes(1);
        expect(priv.stampFailureLogged).toBe(false);
        list.mockRestore();
      } finally {
        priv.leave(mapId, setId, (joined as { connectionId: string }).connectionId);
      }
    });
  });
}
