#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Fail when Prisma migration folder names would run in a different order
// on a fresh install than they did where they were first applied.
//
//   node scripts/check-migration-names.mjs                    # names only
//   node scripts/check-migration-names.mjs --base origin/main # plus: new ones sort last
//   node scripts/check-migration-names.mjs --self-test
//
// Why: Prisma applies migrations in name order. A migration stamped with
// a time that is not the real time, or one that sorts before a migration
// already merged, runs in a different order on a fresh install than in
// production. Names must be `YYYYMMDDHHMMSS_snake_case`, prefixes must be
// unique, a new migration must not be dated more than 36 hours ahead, and
// with --base, every migration not on the base branch must sort after the
// newest one that is.
//
// Folders that already shared a prefix when this guard was added are
// listed in KNOWN_SHARED_PREFIXES. Their order is settled (applied
// everywhere); never rename an applied migration. Add nothing to the list.

import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = 'apps/portal-api/prisma/migrations';
const NAME = /^(\d{14})_[a-z0-9_]+$/;
const MAX_AHEAD_MS = 36 * 60 * 60 * 1000;
const KNOWN_SHARED_PREFIXES = new Set(['20261113120000', '20261129180000', '20261130110000']);

function stamp(prefix) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(prefix);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
}

/** Problems with `names`; `base` is the names already on the base branch, or null. */
export function check(names, { base = null, now = Date.now() } = {}) {
  const problems = [];
  const seen = new Map();
  for (const n of names) {
    const m = NAME.exec(n);
    if (!m) {
      problems.push(`${n}: not YYYYMMDDHHMMSS_snake_case`);
      continue;
    }
    const prefix = m[1];
    if (seen.has(prefix) && !KNOWN_SHARED_PREFIXES.has(prefix)) {
      problems.push(`${n}: shares the prefix ${prefix} with ${seen.get(prefix)}`);
    }
    seen.set(prefix, n);
  }
  const onBase = new Set(base ?? names);
  const baseMax = [...onBase].map((n) => NAME.exec(n)?.[1]).filter(Boolean).sort().pop();
  for (const n of names) {
    const m = NAME.exec(n);
    if (!m || onBase.has(n)) continue;
    if (stamp(m[1]) > now + MAX_AHEAD_MS) {
      problems.push(`${n}: dated more than 36 hours ahead. Use the real time (date -u +%Y%m%d%H%M%S).`);
    }
    if (base && baseMax && m[1] <= baseMax) {
      problems.push(
        `${n}: sorts before or with ${baseMax}, which is already on the base branch. ` +
          'Rename this new migration to a later real timestamp.',
      );
    }
  }
  return problems;
}

function baseNames(ref) {
  const out = execFileSync('git', ['ls-tree', '--name-only', `${ref}:${DIR}/`], { encoding: 'utf8' });
  return out.split('\n').filter((n) => NAME.test(n));
}

function selfTest() {
  const now = Date.UTC(2026, 10, 29, 20, 0, 0);
  const ok = ['20261101000000_a', '20261102000000_b'];
  const cases = [
    ['good names', check(ok, { now }), 0],
    ['bad format', check(['20261101_x'], { now }), 1],
    ['uppercase', check(['20261101000000_Abc'], { now }), 1],
    ['duplicate prefix', check([...ok, '20261102000000_c'], { now }), 1],
    ['grandfathered shared prefix', check(['20261113120000_a', '20261113120000_b'], { now }), 0],
    ['future dated new', check([...ok, '20261205000000_c'], { base: ok, now }), 1],
    ['new sorts last', check([...ok, '20261129190000_c'], { base: ok, now }), 0],
    ['new sorts before newest', check([...ok, '20261101120000_c'], { base: ok, now }), 1],
    ['new equals newest prefix', check([...ok, '20261102000000_c'], { base: ok, now }), 2],
    ['old future-dated one is left alone', check(['20261205000000_old'], { base: ['20261205000000_old'], now }), 0],
  ];
  let failed = 0;
  for (const [label, problems, want] of cases) {
    if (problems.length !== want) {
      failed += 1;
      console.error(`self-test failed: ${label}: expected ${want} problem(s), got ${problems.length}`);
    }
  }
  if (failed) process.exit(1);
  console.log('check-migration-names self-test ok');
}

const args = process.argv.slice(2);
if (args.includes('--self-test')) selfTest();

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);
const names = readdirSync(DIR, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
const baseIdx = args.indexOf('--base');
const problems = check(names, { base: baseIdx >= 0 ? baseNames(args[baseIdx + 1]) : null });
if (problems.length) {
  console.error('Migration names would not run in the same order everywhere:');
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}
console.log(`migration names ok (${names.length} migrations)`);
