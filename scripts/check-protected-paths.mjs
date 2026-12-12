#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Guards the paths listed in .github/protected-paths.txt (the iOS field app and the
// field engine files bundled into it), which carry the App Store additional permission
// (clients/ios/APP-STORE-EXCEPTION.md). That permission only holds while every
// copyright holder of that code agreed to it.
//
//   node scripts/check-protected-paths.mjs closure          engine imports stay inside the list
//   node scripts/check-protected-paths.mjs commits BASE HEAD  commits in BASE..HEAD that touch
//                                                              protected paths come from the owner
//                                                              or a CLA signer
//
// Commit identity is only as strong as git author fields, which anyone can set.
// CODEOWNERS review by the owner is the real gate; this check catches the honest mistake
// (an outside contributor's PR) early and loudly.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';

const git = (...a) => execFileSync('git', a, { encoding: 'utf8' }).trim();
const lines = (f) =>
  readFileSync(f, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

const protectedList = lines('.github/protected-paths.txt');
const isProtected = (p) => protectedList.some((e) => (e.endsWith('/') ? p.startsWith(e) : p === e));

// The owner's own identities, plus our own tools and bots. Our threads commit as the owner.
const OWNER = [/^matthew\.palavido@gmail\.com$/i, /(^|\+)palavido-dev@users\.noreply\.github\.com$/i];
const OWN_TOOLS = [/^noreply@github\.com$/i, /^noreply@anthropic\.com$/i, /^cursoragent@cursor\.com$/i, /\[bot\]@users\.noreply\.github\.com$/i];
const signers = existsSync('.github/cla-signers.txt') ? lines('.github/cla-signers.txt').map((s) => s.toLowerCase()) : [];

function allowed(name, email) {
  if ([...OWNER, ...OWN_TOOLS].some((r) => r.test(email))) return true;
  const login = (email.match(/^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i) || [])[1];
  return signers.includes(email.toLowerCase()) || (login && signers.includes(login.toLowerCase()));
}

function closure() {
  const seen = new Set();
  const stack = ['packages/field-engine/src/index.ts'];
  const resolve = (from, spec) => {
    const t = normalize(join(dirname(from), spec));
    return [`${t}.ts`, t, `${t}/index.ts`].find((c) => existsSync(c) && !c.endsWith('/') && /\.[a-z]+$/.test(c));
  };
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/(?:from|import)\s+['"](\.[^'"]+)['"]/g)) {
      const r = resolve(f, m[1]);
      if (r) stack.push(r);
    }
  }
  return [...seen].sort();
}

const mode = process.argv[2];
let failed = false;

if (mode === 'closure') {
  const outside = closure().filter((f) => !isProtected(f));
  if (outside.length) {
    failed = true;
    console.error('These files are bundled into the iOS app but are not in .github/protected-paths.txt');
    console.error('(and CODEOWNERS). Add them there, after checking who wrote them:');
    for (const f of outside) console.error(`  ${f}`);
  } else console.log(`Engine import closure: ${closure().length} files, all protected.`);
} else if (mode === 'commits') {
  const [base, head] = process.argv.slice(3);
  const shas = git('rev-list', '--no-merges', `${base}..${head}`).split('\n').filter(Boolean);
  for (const sha of shas) {
    const files = git('diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha).split('\n').filter(Boolean);
    const hits = files.filter(isProtected);
    if (!hits.length) continue;
    const people = [];
    const [an, ae, cn, ce] = git('log', '-1', '--format=%an%x09%ae%x09%cn%x09%ce', sha).split('\t');
    people.push([an, ae], [cn, ce]);
    const body = git('log', '-1', '--format=%B', sha);
    for (const m of body.matchAll(/^co-authored-by:\s*(.*?)\s*<([^>]+)>/gim)) people.push([m[1], m[2]]);
    for (const [n, e] of people) {
      if (!allowed(n, e)) {
        failed = true;
        console.error(`${sha.slice(0, 8)}: ${n} <${e}> is not the owner and has no signed CLA, but the commit touches:`);
        for (const h of hits.slice(0, 5)) console.error(`  ${h}`);
      }
    }
  }
  if (!failed) console.log(`Checked ${shas.length} commit(s): protected paths only touched by the owner or CLA signers.`);
} else {
  console.error('usage: check-protected-paths.mjs closure | commits BASE HEAD');
  process.exit(2);
}
process.exit(failed ? 1 : 0);
