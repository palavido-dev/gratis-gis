// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The concurrency hammer on the real app (RB-06 revised plan, section
// 6). Thousands of requests from org A and org B run at once through
// the real services and the real pool, and each answer must be the one
// that caller's own org gets. If a connection ever carried the stamp of
// another request, an answer would show another org's rows or hide the
// caller's own. The pool-level hammer and its negative controls
// (`findUnique`, a lazy query, an array transaction, which must show
// mismatches) are in testing/rls/tenant-pool.pg.spec.ts.

import { ThrottlerStorage } from '@nestjs/throttler';

import { api, type OrgFixture } from './seed.js';
import type { SuiteState } from './suite.js';

type Kind =
  | 'own-item'
  | 'other-item'
  | 'own-features'
  | 'other-features'
  | 'own-list'
  | 'own-exports'
  | 'other-export';
// The two export kinds read org_export, a locked table. The others read
// item and feature rows, which the lock does not cover yet.
const KINDS: Kind[] = [
  'own-item',
  'own-exports',
  'other-item',
  'other-export',
  'own-features',
  'other-features',
  'own-list',
];

export type HammerResult = { checked: number; mismatches: string[] };

const PRIVATE_LAYER = 'data_layer:private';

export async function hammer(state: SuiteState, total: number, parallel: number): Promise<HammerResult> {
  const { A, B } = state.fx;
  const orgs: OrgFixture[] = [A, B];
  const mismatches: string[] = [];
  let checked = 0;
  let next = 0;

  // The hammer is far past the per-minute request budget; the budget is
  // not what it tests, so it is emptied before each request.
  const throttle = state.app.app.get(ThrottlerStorage) as unknown as {
    storage?: Map<string, unknown>;
    hitExpirations?: Map<string, unknown>;
  };

  async function one(n: number): Promise<void> {
    throttle.storage?.clear();
    throttle.hitExpirations?.clear();
    const me = orgs[n % 2]!;
    const other = orgs[(n + 1) % 2]!;
    const kind = KINDS[Math.floor(n / 2) % KINDS.length]!;
    const myItem = me.items[PRIVATE_LAYER]!;
    const theirItem = other.items[PRIVATE_LAYER]!;
    const base = state.app.baseUrl;
    const who = me.users.admin;
    let problem: string | undefined;
    switch (kind) {
      case 'own-item': {
        const r = await api(base, who, 'GET', `/api/items/${myItem}`);
        if (r.status !== 200 || !r.text.includes(myItem)) problem = `own item: ${r.status}`;
        break;
      }
      case 'other-item': {
        const r = await api(base, who, 'GET', `/api/items/${theirItem}`);
        if (r.status !== 404) problem = `other org's item: ${r.status}`;
        break;
      }
      case 'own-features': {
        const r = await api(base, who, 'GET', `/api/items/${myItem}/layers/sites/features-page`);
        const mine = me.featureIds[0]!;
        if (r.status !== 200 || !r.text.includes(mine)) problem = `own features: ${r.status}`;
        else if (other.featureIds.some((f) => r.text.includes(f))) problem = "other org's features";
        break;
      }
      case 'other-features': {
        const r = await api(base, who, 'GET', `/api/items/${theirItem}/layers/sites/features-page`);
        if (r.status !== 404) problem = `other org's features: ${r.status}`;
        break;
      }
      case 'own-exports': {
        const mine = me.jobs.export!;
        const r = await api(base, who, 'GET', '/api/org-exports');
        if (r.status !== 200 || !r.text.includes(mine)) problem = `own exports: ${r.status}`;
        else if (r.text.includes(other.jobs.export!)) problem = "other org's export in the list";
        break;
      }
      case 'other-export': {
        const r = await api(base, who, 'GET', `/api/org-exports/${other.jobs.export!}`);
        if (r.status !== 404) problem = `other org's export: ${r.status}`;
        break;
      }
      case 'own-list': {
        const r = await api(base, who, 'GET', '/api/items');
        if (r.status !== 200 || !r.text.includes(myItem)) problem = `own list: ${r.status}`;
        else if (r.text.includes(theirItem)) problem = "other org's item in the list";
        break;
      }
    }
    checked += 1;
    if (problem) mismatches.push(`request ${n} (${me.key}, ${kind}): ${problem}`);
  }

  async function worker(): Promise<void> {
    for (;;) {
      const n = next++;
      if (n >= total) return;
      await one(n);
    }
  }

  await Promise.all(Array.from({ length: parallel }, worker));
  return { checked, mismatches };
}
