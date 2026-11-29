#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Fail when a function passed to runAsOrg, runAsSystem, runAsAnonymous
// or runInTenantContext returns a lazy thenable (such as an unstarted
// Prisma call) instead of a Promise or a plain value.
//
//   node scripts/check-lazy-context.mjs              # check this checkout
//   node scripts/check-lazy-context.mjs --self-test  # fixtures, then this checkout
//   pnpm check:lazy-context
//
// Why: a Prisma call sends its query on the first `.then()`, not when
// it is written. `runAsSystem('x', () => prisma.a.updateMany(...))`
// returns the unstarted call, and the caller's `await` starts it after
// the context has ended, so the query runs as whoever is awaiting.
// runInTenantContext now starts such a value inside the context as a
// backstop, but the code should say what it means: write
// `async () => await prisma.a.updateMany(...)`, or return a real
// Promise. This check reads the types, so it runs after `prisma
// generate`. Test files and src/testing/ are skipped.

import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = join(root, 'apps/portal-api');
const ts = createRequire(join(apiDir, 'package.json'))('typescript');

const WRAPPERS = new Set(['runAsOrg', 'runAsSystem', 'runAsAnonymous', 'runInTenantContext']);

/** Why `type` is a lazy thenable, or null when it is fine. */
function lazyReason(tc, type) {
  const parts = type.isUnion() ? type.types : [type];
  for (const t of parts) {
    if (!t.getProperty('then')) continue;
    // Native promises start at once. Name check, not identity: the
    // checker has one `Promise` symbol for the lib type.
    const name = (t.getSymbol() ?? t.aliasSymbol)?.getName();
    if (name === 'Promise') continue;
    return tc.typeToString(t);
  }
  return null;
}

/** Problems for the files `include` accepts. */
export function analyze(program, include) {
  const tc = program.getTypeChecker();
  const problems = [];
  for (const sf of program.getSourceFiles()) {
    if (!include(sf.fileName)) continue;
    const visit = (n) => {
      if (ts.isCallExpression(n)) {
        const callee = n.expression;
        const name = ts.isIdentifier(callee)
          ? callee.text
          : ts.isPropertyAccessExpression(callee)
            ? callee.name.text
            : '';
        if (WRAPPERS.has(name)) {
          for (const arg of n.arguments) {
            if (!ts.isArrowFunction(arg) && !ts.isFunctionExpression(arg)) continue;
            const sig = tc.getSignatureFromDeclaration(arg);
            if (!sig) continue;
            const why = lazyReason(tc, tc.getReturnTypeOfSignature(sig));
            if (why) {
              const { line } = sf.getLineAndCharacterOfPosition(arg.getStart());
              problems.push(
                `${relative(root, sf.fileName)}:${line + 1} ${name} callback returns an unstarted ${why}; write async () => await ...`,
              );
            }
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return problems;
}

const LAZY_DECL = `
interface Lazy<T> extends PromiseLike<T> { readonly tag: 'lazy' }
declare const q: { go(): Lazy<number> };
declare function runAsOrg<T>(id: string, fn: () => T): T;
declare function runAsSystem<T>(r: string, fn: () => T): T;
declare function runAsAnonymous<T>(fn: () => T): T;
declare function runInTenantContext<T>(c: object, fn: () => T): T;
`;

function selfTest() {
  const name = '/virtual/fixture.ts';
  const cases = [
    ['lazy arrow in runAsSystem fails', `runAsSystem('x', () => q.go());`, 1],
    ['lazy arrow in runAsOrg fails', `runAsOrg('o', () => q.go());`, 1],
    ['lazy block body fails', `runAsAnonymous(() => { return q.go(); });`, 1],
    ['lazy in runInTenantContext fails', `runInTenantContext({}, () => q.go());`, 1],
    ['lazy or value union fails', `runAsOrg('o', () => (Math.random() > 1 ? q.go() : 1));`, 1],
    ['async await passes', `runAsSystem('x', async () => await q.go());`, 0],
    ['async return of lazy passes (resolved by the async fn)', `runAsSystem('x', async () => q.go());`, 0],
    ['Promise.resolve passes', `runAsOrg('o', () => Promise.resolve(1));`, 0],
    ['plain value passes', `runAsOrg('o', () => 1);`, 0],
    ['void body passes', `runAsOrg('o', () => { q.go(); });`, 0],
    ['other function name passes', `declare function other<T>(fn: () => T): T;\nother(() => q.go());`, 0],
  ];
  let failed = 0;
  for (const [label, body, want] of cases) {
    const src = `${LAZY_DECL}\n${body}`;
    const options = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, types: [] };
    const host = ts.createCompilerHost(options);
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (f, ...rest) =>
      f === name ? ts.createSourceFile(f, src, ts.ScriptTarget.ES2022, true) : read(f, ...rest);
    host.fileExists = (f) => f === name || ts.sys.fileExists(f);
    const program = ts.createProgram([name], options, host);
    const got = analyze(program, (f) => f === name).length;
    const ok = got === want;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} self-test: ${label} (${got} found, want ${want})`);
  }
  if (failed) {
    console.error(`check-lazy-context self-test: ${failed} case(s) failed`);
    process.exit(1);
  }
}

function main() {
  if (process.argv.includes('--self-test')) selfTest();
  const cfgPath = ts.findConfigFile(apiDir, ts.sys.fileExists, 'tsconfig.json');
  const cfg = ts.getParsedCommandLineOfConfigFile(
    cfgPath,
    {},
    {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (d) => {
        throw new Error(String(d.messageText));
      },
    },
  );
  const program = ts.createProgram(cfg.fileNames, { ...cfg.options, noEmit: true });
  const src = join(apiDir, 'src') + '/';
  const problems = analyze(
    program,
    (f) =>
      f.startsWith(src) && !/\.(spec|test)\.[mc]?[tj]s$/.test(f) && !f.startsWith(src + 'testing/'),
  );
  if (problems.length) {
    console.error(
      'Lazy context guard failed. A Prisma call starts at its first .then(), so it must be awaited inside the context:\n' +
        problems.map((p) => `  ${p}`).join('\n'),
    );
    process.exit(1);
  }
  console.log('Lazy context guard: no runAs callback returns an unstarted query.');
}

main();
