// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Two organizations on one install with GRATIS_TENANCY=multi: every
// route of the API, called by org B with org A's ids, must not read,
// list, change or reveal org A's data. See routes.ts and
// docs/testing/org-isolation.md.

import {
  expectVerdict,
  probeOrder,
  runCheck,
  startSuite,
  stopSuite,
  type SuiteState,
} from './suite.js';
import { topicsFor } from './topics.js';
import { seedCoverageProblems } from './seed-coverage.js';
import { tripwireProblems } from './tripwire-allow.js';
import { behaviourProblems, catalogProblems } from './lock-checks.js';
import { hammer } from './hammer.js';
import { wrongStampPass } from './wrong-stamp.js';
import { noContextProblems } from './no-context-allow.js';
import { PrismaService } from '../../prisma/prisma.service.js';

const TEST_URL = process.env.TEST_DATABASE_URL;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the isolation suite would silently skip.',
  );
}

const d = TEST_URL ? describe : describe.skip;

jest.setTimeout(300_000);

// ISOLATION_LOCK=0 runs the suite as the table owner, with no lock to check.
const lockIt = process.env.ISOLATION_LOCK === '0' ? it.skip : it;

d(
  `org isolation over HTTP, multi mode${TEST_URL ? '' : ' (skipped: TEST_DATABASE_URL is unset)'}`,
  () => {
    let state: SuiteState;

    beforeAll(async () => {
      state = await startSuite('multi', TEST_URL!);
    });

    afterAll(async () => {
      await stopSuite(state, TEST_URL!, 'multi');
    });

    it('seed coverage: every org table holds rows of both orgs (before any probe changes them)', async () => {
      const t = state.tripwire!;
      // Organization has no org id column; its own id is the org.
      expect(await seedCoverageProblems(state.pool, [...t.allTables], state.fx)).toEqual([]);
    });

    // Only meaningful on the managed-style run, where nobody is a superuser.
    (process.env.ISOLATION_MANAGED_ADMIN === '1' ? it : it.skip)(
      'managed: tables belong to an ordinary owner and the two logins hold no more than they should',
      async () => {
        const lock = state.lock!;
        const q = async (sql: string, args: unknown[] = []) => (await state.pool.query(sql, args)).rows;
        const owners = await q(
          `SELECT DISTINCT r.rolname, r.rolsuper FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_roles r ON r.oid = c.relowner
            WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
              AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')`,
        );
        expect(owners).toHaveLength(1);
        expect(owners[0].rolsuper).toBe(false);
        // Neither login owns anything in the database.
        const owned = await q(
          `SELECT count(*)::int AS n FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
            WHERE r.rolname = ANY($1) AND c.relnamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname LIKE 'pg_%')`,
          [[lock.appRole, lock.systemRole]],
        );
        expect(owned[0].n).toBe(0);
        const logins = await q(
          `SELECT rolname, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = ANY($1)`,
          [[lock.appRole, lock.systemRole]],
        );
        for (const r of logins) {
          expect(r.rolsuper).toBe(false);
          expect(r.rolcreaterole).toBe(false);
          expect(r.rolcreatedb).toBe(false);
          expect(r.rolbypassrls).toBe(r.rolname === lock.systemRole);
        }
      },
    );

    lockIt('lock: every table is locked or listed with the reason it is not', async () => {
      expect(await catalogProblems(state.pool)).toEqual([]);
    });

    lockIt('lock: each locked table shows an org its own rows, as the real app login', async () => {
      expect(state.lock).toBeDefined();
      expect(await behaviourProblems(state.pool, state.lock!, state.fx)).toEqual([]);
    });

    it.each(topicsFor('multi'))('%s', async (name, topic) => {
      expectVerdict('multi', `topic: ${name}`, await topic.run(state));
    });

    it.each(probeOrder())('%s', async (key, entry) => {
      expectVerdict('multi', key, await runCheck(state, key, entry));
    });

    // Last on purpose: it reads what every test above did.
    it('no query ran with no tenant context', () => {
      const sites = state.app.app.get(PrismaService).noContextSites();
      if (process.env.TRIPWIRE_REPORT) console.log(JSON.stringify([...sites], null, 1));
      expect(noContextProblems(sites)).toEqual([]);
    });

    it('tripwire: no org-context query on an org table is open', () => {
      const t = state.tripwire!;
      expect(t.checked()).toBeGreaterThan(1000);
      if (process.env.TRIPWIRE_REPORT) {
        console.log(JSON.stringify(t.violations(), null, 1));
      }
      expect(tripwireProblems(t.violations())).toEqual([]);
    });

    // After everything that reads the tripwire and the no-context sites:
    // it calls every route again under the wrong stamp.
    lockIt('wrong-stamp pass: no route returns locked data while the database sees an empty org', async () => {
      const r = await wrongStampPass(state);
      if (process.env.TRIPWIRE_REPORT) console.log(JSON.stringify(r.leaks, null, 1));
      expect(r.calls).toBeGreaterThan(500);
      expect(r.problems).toEqual([]);
    });

    it('hammer: thousands of concurrent requests from two orgs each get their own org\'s answer', async () => {
      const r = await hammer(state, 2500, 40);
      expect(r.checked).toBe(2500);
      expect(r.mismatches.slice(0, 5)).toEqual([]);
      const stats = state.app.app.get(PrismaService).poolStats();
      // The pool really did move connections between orgs.
      expect('checkouts' in stats && stats.checkouts.stamped).toBeGreaterThan(500);
    });

    // Negative control: a pool that hands org B's stamp to every
    // request (the bug the hammer exists for) must show mismatches.
    lockIt('hammer: it shows mismatches when connections carry the wrong stamp', async () => {
      const pool = state.app.app.get(PrismaService).tenantPoolForTests()!;
      pool.stampOverride = () => ({ orgId: state.fx.B.orgId, ctx: 'org', userId: '' });
      try {
        const r = await hammer(state, 200, 20);
        expect(r.mismatches.length).toBeGreaterThan(5);
      } finally {
        pool.stampOverride = undefined;
      }
    });

    // Proof the wrong-stamp pass can fail: open one policy and the
    // routes that read that table must show up.
    lockIt('wrong-stamp pass: it catches a planted open policy', async () => {
      await state.pool.query('ALTER POLICY org_export_org ON org_export USING (true)');
      try {
        const r = await wrongStampPass(state);
        expect(r.problems.some((p) => p.startsWith('GET /api/org-exports:'))).toBe(true);
      } finally {
        await state.pool.query(
          'ALTER POLICY org_export_org ON org_export USING (org_id = (SELECT gg_org_id()))',
        );
      }
    });

    // The public branch of item: open it to every stamp (drop the
    // gate, then the whole filter) and the behaviour check must say so.
    lockIt('lock: the behaviour check catches an item policy that opens too far', async () => {
      const original =
        "org_id = (SELECT gg_org_id()) OR (access = 'public' AND deleted_at IS NULL AND (SELECT gg_ctx()) <> 'none')";
      for (const open of [
        "org_id = (SELECT gg_org_id()) OR (access = 'public' AND deleted_at IS NULL)",
        'true',
        "org_id = (SELECT gg_org_id()) OR access IN ('public', 'org')",
      ]) {
        await state.pool.query(`ALTER POLICY item_read ON item USING (${open})`);
        try {
          const problems = await behaviourProblems(state.pool, state.lock!, state.fx);
          expect(problems.some((p) => p.startsWith('item: '))).toBe(true);
        } finally {
          await state.pool.query(`ALTER POLICY item_read ON item USING (${original})`);
        }
      }
    });

    // Proof the behaviour check can fail: open one policy, expect a
    // finding on that table, put the policy back.
    lockIt('lock: the behaviour check catches a planted open policy', async () => {
      await state.pool.query('ALTER POLICY org_usage_event_org ON org_usage_event USING (true)');
      try {
        const problems = await behaviourProblems(state.pool, state.lock!, state.fx);
        expect(problems.some((p) => p.startsWith('org_usage_event: org A sees'))).toBe(true);
      } finally {
        await state.pool.query(
          'ALTER POLICY org_usage_event_org ON org_usage_event USING (org_id = (SELECT gg_org_id()))',
        );
      }
      // Not checked again here: the route probes above remove some seed
      // rows, and the check refuses a table it has no rows to test.
    });
  },
);
