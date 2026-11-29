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

const TEST_URL = process.env.TEST_DATABASE_URL;

if (process.env.REQUIRE_PG_SPECS === '1' && !TEST_URL) {
  throw new Error(
    'REQUIRE_PG_SPECS=1 but TEST_DATABASE_URL is unset; the isolation suite would silently skip.',
  );
}

const d = TEST_URL ? describe : describe.skip;

jest.setTimeout(300_000);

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

    it.each(topicsFor('multi'))('%s', async (name, topic) => {
      expectVerdict('multi', `topic: ${name}`, await topic.run(state));
    });

    it.each(probeOrder())('%s', async (key, entry) => {
      expectVerdict('multi', key, await runCheck(state, key, entry));
    });

    // Last on purpose: it reads what every test above did.
    it('tripwire: no org-context query on an org table is open', () => {
      const t = state.tripwire!;
      expect(t.checked()).toBeGreaterThan(1000);
      if (process.env.TRIPWIRE_REPORT) {
        console.log(JSON.stringify(t.violations(), null, 1));
      }
      expect(tripwireProblems(t.violations())).toEqual([]);
    });
  },
);
