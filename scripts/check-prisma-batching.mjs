#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Fail when apps/portal-api/src uses a Prisma form that Prisma batches
// across requests.
//
//   node scripts/check-prisma-batching.mjs              # check this checkout
//   node scripts/check-prisma-batching.mjs --self-test  # fixtures, then this checkout
//   pnpm check:prisma-batching
//
// Why: Prisma holds every findUnique and findUniqueOrThrow for one tick
// and runs them together, and it does the same for the array form of
// $transaction([...]). The batch runs on the connection of the first
// caller, so a lookup from one request can run under another request's
// organization once the database checks which organization a connection
// belongs to. Use findFirst, findFirstOrThrow, and the callback form
// $transaction(async (tx) => { ... }) instead.
//
// Test files (*.spec.ts, *.test.ts) and src/testing/ are skipped, so a
// test can still prove the guard against the banned forms.

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCAN_DIR = 'apps/portal-api/src';

const RULES = [
  {
    name: 'findUnique',
    pattern: /\.findUnique(?:OrThrow)?\s*[<(]/g,
    hint: 'use findFirst or findFirstOrThrow',
  },
  {
    name: 'array $transaction',
    pattern: /\.\$transaction\s*(?:<[^>()]*>)?\s*\(\s*\[/g,
    hint: 'use the callback form: $transaction(async (tx) => { ... })',
  },
];

/** Blank out comments, keeping line breaks. Strings are kept as they are. */
export function stripComments(src) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') {
        out += next ?? '';
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    out += ch;
    i++;
  }
  return out;
}

/** Banned uses in one file's source: [{ rule, hint, line }]. */
export function findViolations(src) {
  const text = stripComments(src);
  const found = [];
  for (const rule of RULES) {
    for (const m of text.matchAll(rule.pattern)) {
      found.push({
        rule: rule.name,
        hint: rule.hint,
        line: text.slice(0, m.index).split('\n').length,
      });
    }
  }
  return found.sort((a, b) => a.line - b.line);
}

function walk(dir, root, files) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'testing') continue;
      walk(full, root, files);
    } else if (/\.(ts|mts|cts|js|mjs)$/.test(entry.name)) {
      if (/\.(spec|test)\.[mc]?[tj]s$/.test(entry.name)) continue;
      if (entry.name.endsWith('.d.ts')) continue;
      files.push(relative(root, full).split(sep).join('/'));
    }
  }
  return files;
}

function selfTest() {
  const cases = [
    ['findUnique call', 'prisma.user.findUnique({ where: { id } })', 1],
    ['findUniqueOrThrow call', 'prisma.user.findUniqueOrThrow({ where: { id } })', 1],
    ['findUnique with a type argument', 'prisma.user.findUnique<Foo>({ where: { id } })', 1],
    ['array transaction', 'await prisma.$transaction([a, b]);', 1],
    ['array transaction on a new line', 'await prisma.$transaction(\n  [a, b],\n);', 1],
    ['array transaction with a type', 'await prisma.$transaction<X>([a]);', 1],
    ['callback transaction passes', 'await prisma.$transaction(async (tx) => { await tx.a(); });', 0],
    ['transaction of a variable passes', 'await prisma.$transaction(ops);', 0],
    ['findFirst passes', 'prisma.user.findFirst({ where: { id } })', 0],
    ['comment is ignored', '// prisma.user.findUnique({})\n/* $transaction([a]) */', 0],
    ['two sites in one file', 'a.findUnique(1);\nb.findUniqueOrThrow(2);', 2],
  ];
  let failed = 0;
  for (const [name, src, want] of cases) {
    const got = findViolations(src).length;
    const ok = got === want;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} self-test: ${name} (${got} found, want ${want})`);
  }
  if (failed) {
    console.error(`check-prisma-batching self-test: ${failed} case(s) failed`);
    process.exit(1);
  }
}

function main() {
  if (process.argv.includes('--self-test')) selfTest();
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const problems = [];
  for (const file of walk(join(root, SCAN_DIR), root, []).sort()) {
    for (const v of findViolations(readFileSync(join(root, file), 'utf8'))) {
      problems.push(`${file}:${v.line} ${v.rule} is not allowed (${v.hint})`);
    }
  }
  if (problems.length) {
    console.error('Prisma batching guard failed:\n' + problems.map((p) => `  ${p}`).join('\n'));
    process.exit(1);
  }
  console.log('Prisma batching guard: no findUnique and no array $transaction in portal-api.');
}

main();
