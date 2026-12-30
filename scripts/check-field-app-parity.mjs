#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Keeps the Android and iOS field apps from drifting apart at release time.
//
//   node scripts/check-field-app-parity.mjs --base <sha>   # a PR or push
//   node scripts/check-field-app-parity.mjs --self-test    # fixtures only
//   node scripts/check-field-app-parity.mjs                # table syntax only
//
// Reads docs/field-app-parity.md and infra/ci/targets/{android,ios}.release.
// With --base it compares the release files against that commit. When
// neither file changed it only checks that the table parses.
//
// Enforced from 1.4.0 on. A release of an app at a version below 1.4.0 is
// never blocked, so iOS 1.2.x and Android 1.3.x ship as before.
//
// For a change that releases an app at 1.4.0 or later:
//   1. The table must have no row that one app has and the other lacks
//      without a stated platform limit.
//   2. major.minor of the two apps must be able to meet. The app that
//      moves to a new minor must either land on the other app's minor,
//      or be the first to move: the other app sits on this app's
//      previous minor (they were level), or this is the first enforced
//      minor, 1.4. A patch bump inside the current minor is always
//      fine for this rule.
// The two release files may change in one PR or in two PRs. In two PRs
// the first one leads and the second one matches, and neither waits on
// the other. The patch number may differ.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FLOOR = [1, 4, 0];
const STATUSES = new Set(['yes', 'no', 'limit']);

export function parseVersion(text, label) {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#'));
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(line ?? '');
  if (!m) throw new Error(`${label} must hold X.Y.Z, got '${line ?? ''}'`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

const cmp = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
};
const sameMinor = (a, b) => a[0] === b[0] && a[1] === b[1];
const fmt = (v) => v.join('.');

/** Parse the feature table. Returns { rows, errors }. */
export function parseTable(md) {
  const rows = [];
  const errors = [];
  let inSection = false;
  md.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (/^##\s+Features\s*$/.test(line)) inSection = true;
    else if (/^##\s/.test(line)) inSection = false;
    if (!inSection || !line.startsWith('|')) return;
    const cells = line.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (/^-+$/.test(cells[0].replace(/[:\s]/g, '')) || cells[0] === 'Feature') return;
    const n = i + 1;
    if (cells.length !== 4) {
      errors.push(`line ${n}: expected 4 columns (Feature, Android, iOS, Platform limit), got ${cells.length}`);
      return;
    }
    const [feature, android, ios, limit] = cells;
    if (!feature) errors.push(`line ${n}: empty feature name`);
    for (const [who, v] of [['Android', android], ['iOS', ios]]) {
      if (!STATUSES.has(v)) errors.push(`line ${n} (${feature}): ${who} must be yes, no or limit, got '${v}'`);
    }
    rows.push({ feature, android, ios, limit, line: n });
  });
  if (rows.length === 0) errors.push('no rows found under "## Features"');
  return { rows, errors };
}

/** Rows that are drift: one app has it, the other lacks it without a limit. */
export function driftRows(rows) {
  const out = [];
  for (const r of rows) {
    const pair = [r.android, r.ios];
    if (pair.every((s) => s === 'yes')) continue;
    if (!pair.includes('yes')) continue; // neither app has it: not drift
    const lacking = r.android === 'yes' ? r.ios : r.android;
    const who = r.android === 'yes' ? 'iOS' : 'Android';
    if (lacking === 'no') out.push(`${r.feature}: missing on ${who}`);
    else if (lacking === 'limit' && !r.limit) {
      out.push(`${r.feature}: marked a platform limit on ${who} with no reason`);
    }
  }
  return out;
}

/**
 * Decide whether a change to the release files may merge.
 * before/after: { android: [x,y,z], ios: [x,y,z] }. Returns a list of errors.
 */
export function checkRelease(before, after, rows) {
  const errors = [];
  const changed = ['android', 'ios'].filter((p) => cmp(before[p], after[p]) !== 0);
  const enforced = changed.filter((p) => cmp(after[p], FLOOR) >= 0);
  if (enforced.length === 0) return errors;

  for (const d of driftRows(rows)) errors.push(`Parity table: ${d}`);

  for (const p of enforced) {
    const other = p === 'android' ? 'ios' : 'android';
    const name = p === 'android' ? 'Android' : 'iOS';
    const otherName = p === 'android' ? 'iOS' : 'Android';
    if (cmp(after[p], before[p]) < 0) {
      errors.push(`${name} release goes backwards (${fmt(before[p])} to ${fmt(after[p])})`);
      continue;
    }
    if (sameMinor(after[p], before[p])) continue; // patch bump
    // The minor moved.
    if (sameMinor(after[p], after[other])) continue; // landed on the other app
    const otherWasLevel = sameMinor(before[p], before[other]);
    const firstEnforced = after[p][0] === FLOOR[0] && after[p][1] === FLOOR[1];
    if (cmp(after[other], after[p]) > 0 && changed.includes(other)) continue; // same PR, other moves past: reported on that side
    if (otherWasLevel || firstEnforced) {
      if (cmp(after[other], after[p]) > 0) {
        errors.push(`${name} ${fmt(after[p])} is behind ${otherName} ${fmt(after[other])}; bring ${name} to ${after[other][0]}.${after[other][1]}.x`);
      }
      continue; // leading by one step is allowed; the other app follows next
    }
    errors.push(
      `${name} ${fmt(before[p])} to ${fmt(after[p])} would leave ${otherName} at ${fmt(after[other])}, ` +
        `more than one minor behind. Release ${otherName} ${after[p][0]}.${after[p][1]}.x first or in the same PR.`,
    );
  }
  return errors;
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function run(root, base) {
  const errors = [];
  const tablePath = join(root, 'docs/field-app-parity.md');
  if (!existsSync(tablePath)) return ['docs/field-app-parity.md is missing'];
  const { rows, errors: tableErrors } = parseTable(readFileSync(tablePath, 'utf8'));
  errors.push(...tableErrors);

  const after = {};
  for (const p of ['android', 'ios']) {
    after[p] = parseVersion(readFileSync(join(root, `infra/ci/targets/${p}.release`), 'utf8'), `${p}.release`);
  }
  if (!base || /^0+$/.test(base)) return errors;

  const before = {};
  for (const p of ['android', 'ios']) {
    try {
      before[p] = parseVersion(git(['show', `${base}:infra/ci/targets/${p}.release`]), `${p}.release at base`);
    } catch (e) {
      // File absent at base: treat as a first release, nothing to compare.
      before[p] = after[p];
    }
  }
  if (tableErrors.length === 0) errors.push(...checkRelease(before, after, rows));
  return errors;
}

function selfTest() {
  let failed = 0;
  const t = (name, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
    if (!ok) {
      failed++;
      console.log('  got ', JSON.stringify(got), '\n  want', JSON.stringify(want));
    }
  };
  const v = (s) => s.split('.').map(Number);
  const rel = (a, i) => ({ android: v(a), ios: v(i) });
  const clean = [{ feature: 'F', android: 'yes', ios: 'yes', limit: '' }];
  const gap = [{ feature: 'F', android: 'yes', ios: 'no', limit: '' }];
  const lim = [{ feature: 'F', android: 'yes', ios: 'limit', limit: 'iOS has no X' }];
  const limNoWhy = [{ feature: 'F', android: 'yes', ios: 'limit', limit: '' }];
  const n = (b, a, rows) => checkRelease(b, a, rows).length;

  t('iOS 1.2.2 to 1.2.3 is not enforced', n(rel('1.3.2', '1.2.2'), rel('1.3.2', '1.2.3'), gap), 0);
  t('Android 1.3.2 to 1.3.3 is not enforced', n(rel('1.3.2', '1.2.3'), rel('1.3.3', '1.2.3'), gap), 0);
  t('Android first to 1.4.0 with a clean table', n(rel('1.3.2', '1.2.3'), rel('1.4.0', '1.2.3'), clean), 0);
  t('Android 1.4.0 with a gap is blocked', n(rel('1.3.2', '1.2.3'), rel('1.4.0', '1.2.3'), gap), 1);
  t('Android 1.4.0 with a limit and a reason passes', n(rel('1.3.2', '1.2.3'), rel('1.4.0', '1.2.3'), lim), 0);
  t('A limit without a reason is blocked', n(rel('1.3.2', '1.2.3'), rel('1.4.0', '1.2.3'), limNoWhy), 1);
  t('Both to 1.4.0 in one PR', n(rel('1.3.2', '1.2.3'), rel('1.4.0', '1.4.0'), clean), 0);
  t('iOS follows to 1.4.0 in a second PR', n(rel('1.4.0', '1.2.3'), rel('1.4.0', '1.4.0'), clean), 0);
  t('iOS 1.4.0 first, Android 1.3.2 still behind', n(rel('1.3.2', '1.2.3'), rel('1.3.2', '1.4.0'), clean), 0);
  t('Patch bump on one app after both are on 1.4', n(rel('1.4.0', '1.4.0'), rel('1.4.1', '1.4.0'), clean), 0);
  t('Patch bump still needs a clean table', n(rel('1.4.0', '1.4.0'), rel('1.4.1', '1.4.0'), gap), 1);
  t('Patch numbers may differ', n(rel('1.4.2', '1.4.0'), rel('1.4.3', '1.4.0'), clean), 0);
  t('Lead by one minor from level', n(rel('1.4.0', '1.4.0'), rel('1.5.0', '1.4.0'), clean), 0);
  t('Second app catches up to the leader', n(rel('1.5.0', '1.4.0'), rel('1.5.0', '1.5.0'), clean), 0);
  t('Lead by two minors is blocked', n(rel('1.5.0', '1.4.0'), rel('1.6.0', '1.4.0'), clean), 1);
  t('Lagging app hotfix while leader is ahead', n(rel('1.5.0', '1.4.0'), rel('1.5.0', '1.4.1'), clean), 0);
  t('Backwards release is blocked', n(rel('1.4.1', '1.4.1'), rel('1.4.0', '1.4.1'), clean), 1);
  t('No release change is never blocked here', n(rel('1.4.0', '1.4.0'), rel('1.4.0', '1.4.0'), gap), 0);
  t('Both missing is not drift', driftRows([{ feature: 'F', android: 'no', ios: 'no', limit: '' }]).length, 0);

  const md = [
    '## Features',
    '| Feature | Android | iOS | Platform limit |',
    '|---|---|---|---|',
    '| A | yes | yes | |',
    '| B | yes | no | |',
    '| C | maybe | yes | |',
    '| D | yes | yes |',
  ].join('\n');
  const parsed = parseTable(md);
  t('table rows parsed', parsed.rows.length, 3);
  t('table errors found', parsed.errors.length, 2);
  t('empty table is an error', parseTable('## Features\n').errors.length, 1);

  // The real table and release files in this checkout must parse.
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const real = run(root, null);
  t('this checkout parses', real, []);
  return failed;
}

const argv = process.argv.slice(2);
if (argv.includes('--self-test')) {
  process.exit(selfTest() ? 1 : 0);
}
if (import.meta.url === `file://${process.argv[1]}`) {
  const bi = argv.indexOf('--base');
  const base = bi >= 0 ? argv[bi + 1] : null;
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  // Without --base the release files are not compared with the table, so a green run proves nothing about a release.
  if (!base || /^0+$/.test(base)) {
    console.warn(
      '::warning::No usable --base: the table was only checked for syntax. The comparison with the release files was SKIPPED. ' +
        'Run with --base <main sha> before trusting this for a release.',
    );
  }
  let errors;
  try {
    errors = run(root, base);
  } catch (e) {
    errors = [e.message];
  }
  if (errors.length) {
    for (const e of errors) console.error(`::error::${e}`);
    console.error(
      '\nField app parity check failed. See docs/field-app-parity.md. ' +
        'Build the missing feature on the other app and flip its row, or state a real platform limit.',
    );
    process.exit(1);
  }
  console.log(
    !base || /^0+$/.test(base)
      ? 'Field app parity check passed for table syntax only (comparison with the release files skipped: no --base).'
      : 'Field app parity check passed.',
  );
}
