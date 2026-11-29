#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Fail when a findFirst or findFirstOrThrow in apps/portal-api/src can
// get `undefined` (or an untyped value) in its `where`.
//
//   node scripts/check-find-where.mjs              # check this checkout
//   node scripts/check-find-where.mjs --self-test  # fixtures, then this checkout
//   pnpm check:find-where
//
// Why: findUnique threw when its key was undefined. findFirst treats
// `{ id: undefined }` as no filter and returns the first row it finds,
// which can be another organization's row. This check reads the types:
// every value in a literal `where` must be defined and typed. It looks
// at nested object literals too (relation filters) and inside AND, OR
// and NOT, where an undefined value matches every row. A spread inside
// `where` fails, since its keys are unknown.
// A call whose argument or `where` is not an object literal is listed
// but does not fail; review those by hand.
//
// To pass a value that may be missing on purpose, build the filter
// without the key (`...(x ? { orgId: x } : {})` is a spread, so write
// two branches or use a typed helper) or narrow it first.
// Test files and src/testing/ are skipped.

import { createRequire } from 'node:module';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = join(root, 'apps/portal-api');
const ts = createRequire(join(apiDir, 'package.json'))('typescript');

const FIND = /^findFirst(OrThrow)?$/;
const LOGICAL_KEYS = new Set(['AND', 'OR', 'NOT']);

function weak(type) {
  const F = ts.TypeFlags;
  if (type.flags & (F.Any | F.Unknown)) return 'untyped';
  if (type.flags & F.Undefined) return 'undefined';
  if (type.isUnion() && type.types.some((t) => t.flags & (F.Undefined | F.Any | F.Unknown))) {
    return 'may be undefined';
  }
  return null;
}

/** Problems and notes for the files `include` accepts. */
export function analyze(program, include) {
  const tc = program.getTypeChecker();
  const problems = [];
  const notes = [];
  for (const sf of program.getSourceFiles()) {
    if (!include(sf.fileName)) continue;
    const where = (node) => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
      return `${relative(root, sf.fileName)}:${line + 1}`;
    };
    // The value of AND, OR or NOT: one filter, or an array of filters. A
    // literal is checked key by key. Anything else (a variable, a call, a
    // spread of an array) is checked by type: it must be defined, and an
    // array's elements must be defined.
    const checkByType = (node, label) => {
      const t = tc.getTypeAtLocation(node);
      const kind = weak(t);
      if (kind) {
        problems.push(`${where(node)} where.${label} ${kind}: ${tc.typeToString(t)}`);
        return;
      }
      const el = tc.isArrayType(t) ? tc.getTypeArguments(t)[0] : null;
      const elKind = el ? weak(el) : null;
      if (elKind)
        problems.push(`${where(node)} where.${label} elements ${elKind}: ${tc.typeToString(t)}`);
    };
    const checkLogical = (value, prefix) => {
      const label = prefix.slice(0, -1);
      if (ts.isObjectLiteralExpression(value)) {
        checkObject(value, prefix);
      } else if (ts.isArrayLiteralExpression(value)) {
        for (const el of value.elements) {
          if (ts.isObjectLiteralExpression(el)) checkObject(el, prefix);
          else if (ts.isSpreadElement(el)) checkByType(el.expression, label);
          else checkByType(el, label);
        }
      } else {
        checkByType(value, label);
      }
    };
    const checkObject = (obj, prefix) => {
      for (const p of obj.properties) {
        if (ts.isSpreadAssignment(p)) {
          problems.push(`${where(p)} spread inside where (keys unknown)`);
          continue;
        }
        if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) continue;
        const name = p.name.getText();
        const value = ts.isPropertyAssignment(p) ? p.initializer : p.name;
        if (LOGICAL_KEYS.has(name)) {
          // AND, OR and NOT hold filters of their own. An undefined value
          // inside an OR matches every row, so look inside.
          checkLogical(value, `${prefix}${name}.`);
          continue;
        }
        if (ts.isObjectLiteralExpression(value)) {
          checkObject(value, `${prefix}${name}.`);
          continue;
        }
        const kind = weak(tc.getTypeAtLocation(value));
        if (kind)
          problems.push(
            `${where(p)} where.${prefix}${name} ${kind}: ${tc.typeToString(tc.getTypeAtLocation(value))}`,
          );
      }
    };
    const visit = (n) => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        FIND.test(n.expression.name.text)
      ) {
        const arg = n.arguments[0];
        if (!arg || !ts.isObjectLiteralExpression(arg)) {
          if (arg) notes.push(`${where(n)} argument is not an object literal`);
        } else {
          const w = arg.properties.find((p) => p.name && p.name.getText() === 'where');
          if (w && ts.isPropertyAssignment(w)) {
            if (ts.isObjectLiteralExpression(w.initializer)) checkObject(w.initializer, '');
            else notes.push(`${where(n)} where is not an object literal`);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return { problems, notes };
}

function selfTest() {
  const name = '/virtual/fixture.ts';
  const cases = [
    ['defined string passes', 'declare const id: string;\nr.findFirst({ where: { id } });', 0],
    [
      'optional value fails',
      'declare const id: string | undefined;\nr.findFirst({ where: { id } });',
      1,
    ],
    ['any fails', 'declare const id: any;\nr.findFirstOrThrow({ where: { id } });', 1],
    [
      'nested relation value fails',
      'declare const o: string | undefined;\nr.findFirst({ where: { org: { id: o } } });',
      1,
    ],
    ['spread fails', 'declare const f: { a?: string };\nr.findFirst({ where: { ...f } });', 1],
    [
      'OR element fails',
      'declare const id: string | undefined;\nr.findFirst({ where: { OR: [{ id }, { id: "x" }] } });',
      1,
    ],
    [
      'AND element fails',
      'declare const o: string | undefined;\nr.findFirst({ where: { AND: [{ orgId: o }] } });',
      1,
    ],
    [
      'NOT object fails',
      'declare const id: string | undefined;\nr.findFirst({ where: { NOT: { id } } });',
      1,
    ],
    ['NOT array fails', 'declare const id: any;\nr.findFirst({ where: { NOT: [{ id }] } });', 1],
    [
      'nested OR inside a relation fails',
      'declare const id: string | undefined;\nr.findFirst({ where: { org: { OR: [{ id }] } } });',
      1,
    ],
    [
      'AND and OR with defined values pass',
      'declare const id: string;\nr.findFirst({ where: { AND: [{ id }], OR: [{ id }, { n: 1 }], NOT: { id: "x" } } });',
      0,
    ],
    [
      'OR variable that may be undefined fails',
      'declare const f: object[] | undefined;\nr.findFirst({ where: { OR: f } });',
      1,
    ],
    [
      'spread of a defined array passes',
      'declare const e: string | undefined;\nr.findFirst({ where: { OR: [{ a: 1 }, ...(e ? [{ b: e }] : [])] } });',
      0,
    ],
    [
      'array variable of filters passes',
      'declare const c: object[];\nr.findFirst({ where: { AND: c } });',
      0,
    ],
    [
      'array with undefined elements fails',
      'declare const c: (object | undefined)[];\nr.findFirst({ where: { AND: c } });',
      1,
    ],
    ['no where passes', 'r.findFirst({ orderBy: { id: "asc" } });', 0],
    ['literal values pass', 'r.findFirst({ where: { id: "x", n: 1, d: null } });', 0],
  ];
  let failed = 0;
  for (const [label, body, want] of cases) {
    const src = `declare const r: { findFirst(a: object): unknown; findFirstOrThrow(a: object): unknown };\n${body}`;
    const options = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2022, types: [] };
    const host = ts.createCompilerHost(options);
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (f, ...rest) =>
      f === name ? ts.createSourceFile(f, src, ts.ScriptTarget.ES2022, true) : read(f, ...rest);
    host.fileExists = (f) => f === name || ts.sys.fileExists(f);
    const program = ts.createProgram([name], options, host);
    const got = analyze(program, (f) => f === name).problems.length;
    const ok = got === want;
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} self-test: ${label} (${got} found, want ${want})`);
  }
  if (failed) {
    console.error(`check-find-where self-test: ${failed} case(s) failed`);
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
  const { problems, notes } = analyze(
    program,
    (f) =>
      f.startsWith(src) && !/\.(spec|test)\.[mc]?[tj]s$/.test(f) && !f.startsWith(src + 'testing/'),
  );
  for (const n of notes) console.log(`note: ${n}`);
  if (problems.length) {
    console.error(
      'findFirst where guard failed. findFirst treats an undefined value as "no filter":\n' +
        problems.map((p) => `  ${p}`).join('\n'),
    );
    process.exit(1);
  }
  console.log('findFirst where guard: no where value can be undefined or untyped.');
}

main();
