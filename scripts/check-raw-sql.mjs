#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Count hand-written SQL call sites in apps/portal-api/src and compare
// the counts per file with scripts/raw-sql-baseline.json.
//
//   node scripts/check-raw-sql.mjs              # check this checkout
//   node scripts/check-raw-sql.mjs --self-test  # fixtures, then this checkout
//   node scripts/check-raw-sql.mjs --list       # print every site, file:line
//   node scripts/check-raw-sql.mjs --update     # rewrite the baseline
//   node scripts/check-raw-sql.mjs --refresh-lines  # correct the line numbers in the inventory rows
//   pnpm check:raw-sql
//
// Every site must have a row in docs/security/raw-sql-inventory.md.
// The check fails when a file gains, loses or moves a site, so the
// inventory and the baseline change in the same pull request as the
// code. Run with --update only after the inventory is updated. It also
// reports an inventory row that cites a `file:line` which no longer
// holds a site of that kind. That is a note by default, because line
// numbers move with every edit; pass --strict-lines to fail on it.
//
// What counts as a site (comments are ignored):
//   prisma  .$queryRaw / .$executeRaw / .$queryRawUnsafe / .$executeRawUnsafe calls
//   pg      node-postgres calls: client.query, admin.query, writer.query,
//           and this.query<...> (the CopyWriter passthrough)
//   raw     Prisma.raw(...) fragments, which put text into SQL unescaped
// Test files (*.spec.ts, *.test.ts) and src/testing/ are skipped.

import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCAN_DIR = 'apps/portal-api/src';
const BASELINE = 'scripts/raw-sql-baseline.json';
const INVENTORY = 'docs/security/raw-sql-inventory.md';

const PATTERNS = {
  prisma: /\.\$(?:queryRaw|executeRaw)(?:Unsafe)?\s*[<(`]/g,
  pg: /\b(?:client|admin|writer)\.query\s*[<(]|\bthis\.query\s*</g,
  raw: /\bPrisma\.raw\s*\(/g,
};
const KINDS = Object.keys(PATTERNS);

// The three session settings the connection pool stamps for row-level
// security. Only the pool file may name them: code that wrote one could
// act for another org, or read the stamp and trust it. `gratis.claim_token`
// and other names stay allowed.
const FORBIDDEN_SETTINGS = /\bgratis\.(?:org_id|ctx|user_id)\b/g;
const SETTINGS_ALLOWED_IN = new Set(['apps/portal-api/src/common/tenant-pool.ts']);

/** Lines in one file's source that name a stamp setting (comments ignored). */
export function findForbiddenSettings(src) {
  const text = stripComments(src);
  const hits = [];
  for (const m of text.matchAll(FORBIDDEN_SETTINGS)) {
    hits.push({ name: m[0], line: text.slice(0, m.index).split('\n').length });
  }
  return hits;
}

/**
 * Blank out comments, keeping line breaks so line numbers stay right.
 * Strings and template literals are kept as they are: a "//" inside a
 * string is not a comment. This is a small scanner, not a full parser.
 */
export function stripComments(src) {
  let out = '';
  let i = 0;
  /** @type {null | "'" | '"' | '`'} */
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

/** Sites in one file's source: [{ kind, line }]. */
export function findSites(src) {
  const text = stripComments(src);
  const sites = [];
  for (const kind of KINDS) {
    for (const m of text.matchAll(PATTERNS[kind])) {
      const line = text.slice(0, m.index).split('\n').length;
      sites.push({ kind, line });
    }
  }
  return sites.sort((a, b) => a.line - b.line);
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

/** { file: { prisma, pg, raw } } for files with at least one site. */
function countTree(root) {
  const counts = {};
  const listing = [];
  /** `file:line` (relative to SCAN_DIR) to the kinds found on that line. */
  const at = new Map();
  for (const file of walk(join(root, SCAN_DIR), root, []).sort()) {
    const sites = findSites(readFileSync(join(root, file), 'utf8'));
    if (!sites.length) continue;
    const c = Object.fromEntries(KINDS.map((k) => [k, 0]));
    for (const s of sites) {
      c[s.kind]++;
      listing.push(`${file}:${s.line} ${s.kind}`);
      const cite = `${file.slice(SCAN_DIR.length + 1)}:${s.line}`;
      at.set(cite, [...(at.get(cite) ?? []), s.kind]);
    }
    counts[file] = c;
  }
  return { counts, listing, at };
}

// One inventory row: `| <n> | \`<file>:<line>\` | <kind> |`. Bounded and anchored.
const CITE_ROW = /^\| (\d{1,5}[a-z]?) \| `([A-Za-z0-9_./-]{1,200}):(\d{1,6})` \| (prisma|pg|raw) \|/;

/** Inventory rows that cite a site: [{ row, cite, kind }]. */
export function citedSites(markdown) {
  const out = [];
  for (const line of markdown.split('\n')) {
    const m = CITE_ROW.exec(line);
    if (m) out.push({ row: m[1], cite: `${m[2]}:${m[3]}`, kind: m[4] });
  }
  return out;
}

/**
 * The inventory text with each row's line number corrected. Rows of one file and kind are matched to that
 * file's sites of the same kind in order of line, which holds while the baseline counts match. A file whose
 * row count differs from its site count is left alone and named in `skipped`.
 */
export function refreshCitations(markdown, listing) {
  const sites = new Map();
  for (const entry of listing) {
    const m = /^(.+):(\d+) (prisma|pg|raw)$/.exec(entry);
    if (!m) continue;
    const key = `${m[1].slice(SCAN_DIR.length + 1)}|${m[3]}`;
    sites.set(key, [...(sites.get(key) ?? []), Number(m[2])]);
  }
  const lines = markdown.split('\n');
  const rows = new Map();
  lines.forEach((line, i) => {
    const m = CITE_ROW.exec(line);
    if (!m) return;
    const key = `${m[2]}|${m[4]}`;
    rows.set(key, [...(rows.get(key) ?? []), { i, row: m[1], line: Number(m[3]), file: m[2] }]);
  });
  let changed = 0;
  const skipped = [];
  for (const [key, list] of rows) {
    const want = (sites.get(key) ?? []).slice().sort((x, y) => x - y);
    const order = list.map((r, n) => ({ ...r, n })).sort((x, y) => x.line - y.line || x.n - y.n);
    if (want.length !== list.length) {
      // The inventory groups or leaves out some sites of this file, so a row cannot be matched by order.
      skipped.push(key.split('|')[0]);
      continue;
    }
    const target = want;
    order.forEach((r, k) => {
      const to = target[k];
      if (to === undefined || r.line === to) return;
      lines[r.i] = lines[r.i].replace(`\`${r.file}:${r.line}\``, `\`${r.file}:${to}\``);
      changed++;
    });
  }
  return { text: lines.join('\n'), changed, skipped: [...new Set(skipped)] };
}

/** A method or function declaration line: its name, or null. Class members sit at two spaces, top level code at none. */
const DECLARATION = /^ {0,2}(?:export\s+)?(?:(?:private|public|protected|static|async|readonly|override)\s+)*(?:function\s*\*?\s*)?([A-Za-z_$][\w$]*)\s*(?:<[^>(]*>)?\(/;
const NOT_A_NAME = new Set(['if', 'for', 'while', 'switch', 'return', 'catch', 'constructor', 'super', 'await', 'throw']);

/**
 * Rows whose cited line is 0, or lies outside the function the row names, as messages. A row names its
 * function in the fourth column in backticks; a row that names something else (a class, "various") is skipped.
 */
export function functionProblems(markdown, readSource) {
  const problems = [];
  for (const c of citedSites(markdown)) {
    const [file, lineText] = c.cite.split(/:(?=\d+$)/);
    const line = Number(lineText);
    if (line === 0) {
      problems.push(`row ${c.row}: ${c.cite} cites line 0`);
      continue;
    }
    const row = markdown.split('\n').find((l) => l.startsWith(`| ${c.row} | \`${c.cite}\``));
    const name = /^\|[^|]*\|[^|]*\|[^|]*\| `([A-Za-z_$][\w$]*)` \|/.exec(row ?? '')?.[1];
    if (!name) continue;
    const src = readSource(file);
    if (src === null) continue;
    const text = src.split('\n');
    let enclosing = null;
    for (let i = Math.min(line, text.length) - 1; i >= 0; i--) {
      const m = DECLARATION.exec(text[i]);
      if (m && !NOT_A_NAME.has(m[1])) {
        enclosing = m[1];
        break;
      }
    }
    if (enclosing !== null && enclosing !== name) {
      problems.push(`row ${c.row}: ${c.cite} is inside ${enclosing}, the row names ${name}`);
    }
  }
  return problems;
}

/** The name of the function or method that holds a line, or null. */
function enclosingFunction(textLines, line) {
  for (let i = Math.min(line, textLines.length) - 1; i >= 0; i--) {
    const m = DECLARATION.exec(textLines[i]);
    if (m && !NOT_A_NAME.has(m[1])) return m[1];
  }
  return null;
}

/**
 * Compares the inventory with the tree by file and function, in both directions. A site in a function that
 * no row of its file and kind names has no row (a removed row and a new call in the same file would
 * otherwise cancel out, since the counts stay equal). A function a row names that holds no site of the
 * kind has a row for nothing. Rows name their functions in the fourth column, in backticks, separated by
 * commas; a row that names something that is not a function declared in the file (a class, "various") is
 * not compared. `sitesByFile` is { file: [{ kind, line }] }, `readSource(file)` the file's text or null.
 */
export function coverageProblems(markdown, sitesByFile, readSource) {
  const named = new Map(); // `file|kind` -> Map(name -> first row id)
  for (const line of markdown.split('\n')) {
    const m = /^\| (\d{1,5}[a-z]?) \| `([A-Za-z0-9_./-]{1,200}):\d{1,6}` \| (prisma|pg|raw) \| ([^|]{1,400}) \|/.exec(line);
    if (!m) continue;
    const key = `${m[2]}|${m[3]}`;
    const names = named.get(key) ?? new Map();
    for (const n of m[4].matchAll(/`([A-Za-z_$][\w$]*)`/g)) if (!names.has(n[1])) names.set(n[1], m[1]);
    named.set(key, names);
  }
  const problems = [];
  const files = new Set([...sitesByFile.keys(), ...[...named.keys()].map((k) => k.split('|')[0])]);
  for (const file of [...files].sort()) {
    const src = readSource(file);
    if (src === null) continue;
    const text = src.split('\n');
    const declared = new Set(text.map((l) => DECLARATION.exec(l)?.[1]).filter(Boolean));
    for (const kind of ['prisma', 'pg', 'raw']) {
      const names = named.get(`${file}|${kind}`) ?? new Map();
      const here = (sitesByFile.get(file) ?? []).filter((x) => x.kind === kind);
      const inFunction = new Set();
      for (const x of here) {
        const fn = enclosingFunction(text, x.line);
        if (fn !== null) inFunction.add(fn);
        if (fn !== null && !names.has(fn) && declared.has(fn)) {
          problems.push(`${file}:${x.line} (${kind}) is in ${fn}, which no row of this file names`);
        }
      }
      for (const [name, row] of names) {
        if (declared.has(name) && !inFunction.has(name)) {
          problems.push(`row ${row}: ${file} names ${name} for ${kind}, but ${name} holds no ${kind} site`);
        }
      }
    }
  }
  return problems;
}

/** Rows whose cited line holds no site of their kind, as messages. */
export function staleCitations(cited, at) {
  const problems = [];
  for (const c of cited) {
    if (!(at.get(c.cite) ?? []).includes(c.kind)) {
      problems.push(`row ${c.row}: ${c.cite} holds no ${c.kind} site`);
    }
  }
  return problems;
}

/** Differences between the baseline and the tree, as messages. */
export function compare(baseline, actual) {
  const problems = [];
  const files = new Set([...Object.keys(baseline), ...Object.keys(actual)]);
  for (const file of [...files].sort()) {
    for (const kind of KINDS) {
      const want = baseline[file]?.[kind] ?? 0;
      const got = actual[file]?.[kind] ?? 0;
      if (got > want) {
        problems.push(`${file}: ${got - want} new ${kind} site(s) (baseline ${want}, now ${got})`);
      } else if (got < want) {
        problems.push(`${file}: ${want - got} ${kind} site(s) gone (baseline ${want}, now ${got})`);
      }
    }
  }
  return problems;
}

/** Files other than the pool that name a stamp setting, as messages. */
function forbiddenSettingProblems(root) {
  const problems = [];
  for (const file of walk(join(root, SCAN_DIR), root, []).sort()) {
    if (SETTINGS_ALLOWED_IN.has(file)) continue;
    for (const h of findForbiddenSettings(readFileSync(join(root, file), 'utf8'))) {
      problems.push(`${file}:${h.line} names ${h.name}`);
    }
  }
  return problems;
}

function totals(counts) {
  const t = Object.fromEntries(KINDS.map((k) => [k, 0]));
  for (const c of Object.values(counts)) for (const k of KINDS) t[k] += c[k] ?? 0;
  return t;
}

function selfTest() {
  const cases = [
    { name: 'prisma tagged call', src: 'await this.prisma.$queryRaw`SELECT 1`;', want: 1 },
    { name: 'prisma generic call', src: 'await tx.$queryRaw<{ a: number }[]>`SELECT 1`;', want: 1 },
    { name: 'unsafe call', src: 'await db.$executeRawUnsafe(sql, a);', want: 1 },
    { name: 'pg client call', src: "await client.query('SELECT 1');", want: 1 },
    { name: 'Prisma.raw fragment', src: "const d = Prisma.raw('DESC');", want: 1 },
    { name: 'line comment ignored', src: '// use $queryRaw`x` or client.query(', want: 0 },
    { name: 'block comment ignored', src: '/* tx.$executeRaw`x` */', want: 0 },
    { name: 'type reference ignored', src: "type R = Pick<Prisma.TransactionClient, '$queryRaw'>;", want: 0 },
    { name: 'url in string is not a comment', src: "const u = 'http://x'; await c.$queryRaw`SELECT 1`;", want: 1 },
    { name: 'non-sql query call ignored', src: 'await this.features.query(id, opts);', want: 0 },
  ];
  let failed = 0;
  for (const c of cases) {
    const got = findSites(c.src).length;
    const ok = got === c.want;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} self-test: ${c.name} (${got} site(s), want ${c.want})`);
  }
  const base = { 'a.ts': { prisma: 2, pg: 0, raw: 0 } };
  const cmp = [
    { name: 'same counts pass', actual: { 'a.ts': { prisma: 2, pg: 0, raw: 0 } }, want: 0 },
    { name: 'new site fails', actual: { 'a.ts': { prisma: 3, pg: 0, raw: 0 } }, want: 1 },
    { name: 'moved site fails twice', actual: { 'a.ts': { prisma: 1, pg: 0, raw: 0 }, 'b.ts': { prisma: 1, pg: 0, raw: 0 } }, want: 2 },
    { name: 'removed file fails', actual: {}, want: 1 },
  ];
  for (const c of cmp) {
    const got = compare(base, c.actual).length;
    const ok = got === c.want;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} self-test: ${c.name} (${got} problem(s), want ${c.want})`);
  }
  const md = [
    '| # | Site | Kind |',
    '| 1 | `a/b.ts:10` | prisma | x |',
    '| 2 | `a/b.ts:12` | pg | x |',
    'text that mentions `a/b.ts:99`',
  ].join('\n');
  const cited = citedSites(md);
  const sitesAt = (entries) => new Map(entries);
  const lines = [
    { name: 'inventory rows parsed', got: cited.length, want: 2 },
    {
      name: 'cited lines that hold their site pass',
      got: staleCitations(cited, sitesAt([['a/b.ts:10', ['prisma']], ['a/b.ts:12', ['pg']]])).length,
      want: 0,
    },
    {
      name: 'a moved site fails its row',
      got: staleCitations(cited, sitesAt([['a/b.ts:11', ['prisma']], ['a/b.ts:12', ['pg']]])).length,
      want: 1,
    },
    {
      name: 'a site of another kind fails its row',
      got: staleCitations(cited, sitesAt([['a/b.ts:10', ['raw']], ['a/b.ts:12', ['pg']]])).length,
      want: 1,
    },
    { name: 'a file that is gone fails its rows', got: staleCitations(cited, sitesAt([])).length, want: 2 },
  ];
  for (const c of lines) {
    const ok = c.got === c.want;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} self-test: ${c.name} (${c.got}, want ${c.want})`);
  }
  const refreshed = refreshCitations(
    ['| 1 | `a/b.ts:10` | prisma | x |', '| 2 | `a/b.ts:12` | pg | x |'].join('\n'),
    [`${SCAN_DIR}/a/b.ts:14 prisma`, `${SCAN_DIR}/a/b.ts:15 pg`],
  );
  for (const c of [
    { name: 'refresh moves a row to its site', got: refreshed.text.includes('`a/b.ts:14` | prisma') && refreshed.text.includes('`a/b.ts:15` | pg'), want: true },
  ]) {
    const ok = c.got === c.want;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} self-test: ${c.name} (${c.got}, want ${c.want})`);
  }
  const src = ['export class A {', '  async one() {', '    await x.$queryRaw`SELECT 1`;', '  }', '  async two() {', '    await x.$queryRaw`SELECT 2`;', '  }', '}'].join('\n');
  const inv = (line, fn) => `| 1 | \`a/b.ts:${line}\` | prisma | \`${fn}\` | t |`;
  for (const c of [
    { name: 'a row inside its function passes', got: functionProblems(inv(3, 'one'), () => src).length, want: 0 },
    { name: 'a row inside another function fails', got: functionProblems(inv(6, 'one'), () => src).length, want: 1 },
    { name: 'line 0 fails', got: functionProblems(inv(0, 'one'), () => src).length, want: 1 },
  ]) {
    const ok = c.got === c.want;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} self-test: ${c.name} (${c.got}, want ${c.want})`);
  }
  const lettered = [
    '| 17 | `a/b.ts:3` | prisma | `one` | t |',
    '| 17a | `a/b.ts:6` | prisma | `two` | t |',
  ].join('\n');
  const sitesIn = new Map([['a/b.ts', [{ kind: 'prisma', line: 3 }, { kind: 'prisma', line: 6 }]]]);
  for (const c of [
    { name: 'a row with a letter is read', got: citedSites(lettered).map((r) => r.row).join(','), want: '17,17a' },
    { name: 'a row with a letter outside its function fails', got: functionProblems(lettered.replace('a/b.ts:6', 'a/b.ts:3'), () => src).length, want: 1 },
    { name: 'a row with a letter inside its function passes', got: functionProblems(lettered, () => src).length, want: 0 },
    { name: 'every function has a row', got: coverageProblems(lettered, sitesIn, () => src).length, want: 0 },
    {
      name: 'a removed row and a new call in another function do not cancel out',
      got: coverageProblems(lettered.split('\n')[0], sitesIn, () => src).length,
      want: 1,
    },
    {
      name: 'a row for a function with no site fails',
      got: coverageProblems(`${lettered}\n| 17b | \`a/b.ts:6\` | prisma | \`three\` | t |`, sitesIn, () => `${src}\n  async three() {}`).length,
      want: 1,
    },
  ]) {
    const ok = c.got === c.want;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} self-test: ${c.name} (${c.got}, want ${c.want})`);
  }
  const names = [
    { name: 'a stamp setting in a string is found', src: "sql`SELECT set_config('gratis.org_id', ${x}, false)`", want: 1 },
    { name: 'all three names are found', src: "'gratis.org_id' 'gratis.ctx' 'gratis.user_id'", want: 3 },
    { name: 'a stamp setting in a comment is ignored', src: "// reads gratis.org_id\nconst a = 1;", want: 0 },
    { name: 'gratis.claim_token stays allowed', src: "current_setting('gratis.claim_token')", want: 0 },
    { name: 'a longer name is not the setting', src: "'gratis.ctx_other'", want: 0 },
  ];
  for (const c of names) {
    const got = findForbiddenSettings(c.src).length;
    const ok = got === c.want;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} self-test: ${c.name} (${got}, want ${c.want})`);
  }
  if (failed) {
    console.error(`check-raw-sql self-test: ${failed} case(s) failed`);
    process.exit(1);
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--self-test')) selfTest();

  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const { counts, listing, at } = countTree(root);
  const t = totals(counts);
  const summary = `${t.prisma + t.pg + t.raw} sites (prisma ${t.prisma}, pg ${t.pg}, raw ${t.raw}) in ${Object.keys(counts).length} files`;

  if (args.includes('--list')) {
    for (const l of listing) console.log(l);
    console.log(summary);
    return;
  }

  if (args.includes('--refresh-lines')) {
    const file = join(root, INVENTORY);
    const out = refreshCitations(readFileSync(file, 'utf8'), listing);
    writeFileSync(file, out.text);
    console.log(`Corrected ${out.changed} line number(s) in ${INVENTORY}.`);
    if (out.skipped.length) console.log(`Left alone, the row count differs from the site count, so correct these by hand: ${out.skipped.join(', ')}`);
    return;
  }

  if (args.includes('--update')) {
    const body = { _readme: `Raw SQL sites per file. Every site has a row in ${INVENTORY}. Regenerate with: node scripts/check-raw-sql.mjs --update`, files: counts };
    writeFileSync(join(root, BASELINE), `${JSON.stringify(body, null, 2)}\n`);
    console.log(`Wrote ${BASELINE}: ${summary}.`);
    return;
  }

  if (!existsSync(join(root, BASELINE))) {
    console.error(`${BASELINE} is missing. Run: node scripts/check-raw-sql.mjs --update`);
    process.exit(1);
  }
  const baseline = JSON.parse(readFileSync(join(root, BASELINE), 'utf8')).files ?? {};
  const settingProblems = forbiddenSettingProblems(root);
  if (settingProblems.length) {
    console.error('Only apps/portal-api/src/common/tenant-pool.ts may name the connection stamp settings:');
    for (const p of settingProblems) console.error(`  ${p}`);
    process.exit(1);
  }
  const problems = compare(baseline, counts);
  if (problems.length) {
    console.error('Raw SQL call sites differ from the baseline:');
    for (const p of problems) console.error(`  ${p}`);
    console.error('');
    console.error(`Add each new or moved site to ${INVENTORY} (file, function,`);
    console.error('tables, where the id comes from, and the access check), remove rows');
    console.error('for sites that are gone, then update the baseline:');
    console.error('  node scripts/check-raw-sql.mjs --update');
    console.error('List every site with: node scripts/check-raw-sql.mjs --list');
    process.exit(1);
  }
  const stale = staleCitations(citedSites(readFileSync(join(root, INVENTORY), 'utf8')), at);
  if (stale.length) {
    console.error(`${INVENTORY} cites lines that no longer hold a raw SQL site:`);
    for (const p of stale) console.error(`  ${p}`);
    console.error('Correct the line numbers from: node scripts/check-raw-sql.mjs --list');
    // Line numbers move whenever a file with raw SQL is edited, so a
    // stale one is reported but only fails the run when asked to.
    if (args.includes('--strict-lines')) process.exit(1);
    console.log(`Raw SQL sites match the baseline: ${summary}. ${stale.length} inventory line(s) need a refresh.`);
    return;
  }
  if (args.includes('--strict-lines')) {
    const wrong = functionProblems(readFileSync(join(root, INVENTORY), 'utf8'), (file) => {
      const path = join(root, SCAN_DIR, file);
      return existsSync(path) ? readFileSync(path, 'utf8') : null;
    });
    if (wrong.length) {
      console.error(`${INVENTORY} cites lines outside the function a row names:`);
      for (const p of wrong) console.error(`  ${p}`);
      process.exit(1);
    }
    const sitesByFile = new Map();
    for (const entry of listing) {
      const m = /^(.+):(\d+) (prisma|pg|raw)$/.exec(entry);
      if (!m) continue;
      const file = m[1].slice(SCAN_DIR.length + 1);
      sitesByFile.set(file, [...(sitesByFile.get(file) ?? []), { kind: m[3], line: Number(m[2]) }]);
    }
    const uncovered = coverageProblems(readFileSync(join(root, INVENTORY), 'utf8'), sitesByFile, (file) => {
      const path = join(root, SCAN_DIR, file);
      return existsSync(path) ? readFileSync(path, 'utf8') : null;
    });
    if (uncovered.length) {
      console.error(`${INVENTORY} and the code differ by function:`);
      for (const p of uncovered) console.error(`  ${p}`);
      process.exit(1);
    }
  }
  console.log(`Raw SQL sites match the baseline and the inventory lines: ${summary}.`);
}

main();
