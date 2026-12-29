#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Fail when server code uses a value (other than a component) that a
// 'use client' module exports.
//
//   node scripts/check-client-boundary.mjs              # check this checkout
//   node scripts/check-client-boundary.mjs --self-test  # fixtures, then this checkout
//
// Why: Next.js replaces every export of a 'use client' module with a
// reference when a server component imports it. A component can be
// rendered through that reference, but calling a plain function (or
// reading a constant) throws "Attempted to call x() from the server
// but x is on the client" when the page renders. Type checking and the
// build both pass, because the import is valid TypeScript. Move the
// function or constant to a module without 'use client' and import it
// from there in both places.
//
// Server code is every module without a 'use client' directive that a
// server entry (page, layout, route, loading, error, not-found,
// template, default, middleware, instrumentation, and the metadata files
// such as opengraph-image, sitemap, robots, icon and manifest) reaches without
// passing through a client module. A helper only client modules import
// is not server code. Types are fine. A name that starts with an upper-case letter is taken
// to be a component, and useX a hook; ALL_CAPS is a constant. Everything else imported from a client module
// into server code is reported, including `import * as` and re-exports.
// A file that is only ever imported by client modules can mark itself
// with a 'use client' directive to opt out.

import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ts = createRequire(join(root, 'apps/portal-web/package.json'))('typescript');

/** Components render fine through a client reference; a hook never runs outside a component. */
function isComponentOrHook(n) {
  // ALL_CAPS (LIMIT, STATUS_LABELS) is a constant, not a component.
  if (/^[A-Z][A-Z0-9_]+$/.test(n)) return false;
  return /^[A-Z]/.test(n) || /^use[A-Z]/.test(n);
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name) && !/\.(spec|test)\.tsx?$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

function parse(file) {
  const text = readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let client = false;
  for (const st of sf.statements) {
    if (ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression)) {
      if (st.expression.text === 'use client') client = true;
    } else break;
  }
  return { sf, client };
}

function resolveSpec(spec, from, srcDir) {
  let base;
  if (spec.startsWith('@/')) base = join(srcDir, spec.slice(2));
  else if (spec.startsWith('.')) base = resolve(dirname(from), spec);
  else return null;
  const stripped = base.replace(/\.jsx?$/, '');
  for (const c of [stripped + '.ts', stripped + '.tsx', base + '.ts', base + '.tsx', join(base, 'index.ts'), join(base, 'index.tsx'), base]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

/** Entry names only count under app/, and middleware and instrumentation at the src root. */
function isEntryLocationIn(srcDir, f) {
  const rel = relative(srcDir, f).split('\\').join('/');
  return rel.startsWith('app/') || /^(middleware|instrumentation)\.tsx?$/.test(rel);
}

/** Findings for the files under srcDir. */
export function check(srcDir) {
  const files = walk(srcDir);
  const info = new Map(files.map((f) => [f, parse(f)]));
  const found = [];
  const ENTRY = /(^|[\\/])(page|layout|route|loading|error|global-error|not-found|global-not-found|forbidden|unauthorized|template|default|middleware|instrumentation|opengraph-image|twitter-image|icon|apple-icon|sitemap|robots|manifest)\.tsx?$/;
  // Static imports and exports, plus import('x') anywhere in the file.
  const specsOf = (sf) => {
    const out = [];
    const visit = (n) => {
      if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) out.push(n.moduleSpecifier.text);
      else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) out.push(n.arguments[0].text);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
  };
  const server = new Set();
  const queue = files.filter((f) => ENTRY.test(f) && isEntryLocationIn(srcDir, f) && !info.get(f).client);
  while (queue.length) {
    const f = queue.pop();
    if (server.has(f)) continue;
    server.add(f);
    for (const st of specsOf(info.get(f).sf)) {
      const t = resolveSpec(st, f, srcDir);
      if (t && info.has(t) && !info.get(t).client) queue.push(t);
    }
  }
  for (const [file, { sf }] of info) {
    if (!server.has(file)) continue;
    const report = (node, name, target) => {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
      found.push(`${relative(root, file)}:${line + 1}  ${name} comes from the client module ${relative(root, target)}`);
    };
    for (const st of sf.statements) {
      const spec = (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier;
      if (!spec || !ts.isStringLiteral(spec)) continue;
      const target = resolveSpec(spec.text, file, srcDir);
      if (!target || !info.get(target)?.client) continue;
      if (ts.isImportDeclaration(st)) {
        const c = st.importClause;
        if (!c || c.isTypeOnly) continue;
        if (c.name && !isComponentOrHook(c.name.text)) report(c, c.name.text, target);
        const nb = c.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) report(nb, `* as ${nb.name.text}`, target);
        else if (nb) {
          for (const el of nb.elements) {
            if (el.isTypeOnly) continue;
            const original = (el.propertyName ?? el.name).text;
            if (!isComponentOrHook(original)) report(el, original, target);
          }
        }
      } else if (!st.isTypeOnly) {
        if (!st.exportClause) report(st, '* (re-export)', target);
        else if (ts.isNamedExports(st.exportClause)) {
          for (const el of st.exportClause.elements) {
            const original = (el.propertyName ?? el.name).text;
            if (!el.isTypeOnly && !isComponentOrHook(original)) report(el, original, target);
          }
        }
      }
    }
  }
  return found;
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'client-boundary-'));
  try {
    mkdirSync(join(dir, 'app'), { recursive: true });
    const put = (n, s) => writeFileSync(join(dir, n), s);
    put('app/client.tsx', "'use client';\nexport function Widget() { return null; }\nexport function helperOf(x: number) { return x; }\nexport const LIMIT = 3;\nexport type Shape = { a: number };\n");
    put('app/page.tsx', "import './ok-server';\nimport './bad-call';\nimport './bad-ns';\nimport './bad-reexport';\nimport './bad-const';\nimport './bad-js';\nimport './lazy-parent';\nimport './one-letter';\nexport default function P() { return null; }\n");
    put('app/only-client-uses.ts', "import { helperOf } from './client';\nexport const q = helperOf(3);\n");
    put('app/ok-server.tsx', "import { Widget, type Shape } from './client';\nimport type { helperOf } from './client';\nexport const x: Shape | null = null; void Widget; void (null as unknown as typeof helperOf);\n");
    put('app/ok-client.tsx', "'use client';\nimport { helperOf } from './client';\nimport './only-client-uses';\nexport const y = helperOf(1);\n");
    put('app/bad-call.tsx', "import { Widget, helperOf } from '@/app/client';\nexport const z = helperOf(2); void Widget;\n");
    put('app/bad-ns.tsx', "import * as c from './client';\nexport const n = c;\n");
    put('app/bad-const.tsx', "import { LIMIT } from './client';\nexport const k = LIMIT;\n");
    put('app/bad-js.tsx', "import { helperOf } from './client.js';\nexport const j = helperOf(4);\n");
    put('app/lazy-parent.ts', "export const load = () => import('./bad-dynamic');\n");
    put('app/bad-dynamic.ts', "import { helperOf } from './client';\nexport const d = helperOf(5);\n");
    put('app/sitemap.ts', "import { helperOf } from './client';\nexport default () => helperOf(6);\n");
    mkdirSync(join(dir, 'lib'), { recursive: true });
    put('lib/icon.ts', "import { helperOf } from '../app/client';\nexport const i = helperOf(7);\n");
    put('app/one-letter.tsx', "import { X } from './client-x';\nexport const o = X;\n");
    put('app/client-x.tsx', "'use client';\nexport function X() { return null; }\n");
    put('app/bad-reexport.ts', "export { helperOf } from './client';\n");
    const got = check(dir).map((s) => s.split('  ')[0].replace(/:\d+$/, '')).sort();
    // the '@/' alias resolves against srcDir, so bad-call uses dir/app/client
    const want = ['app/bad-call.tsx', 'app/bad-ns.tsx', 'app/bad-reexport.ts', 'app/bad-const.tsx', 'app/bad-js.tsx', 'app/bad-dynamic.ts', 'app/sitemap.ts'].map((f) => relative(root, join(dir, f))).sort();
    if (JSON.stringify(got) !== JSON.stringify(want)) {
      console.error('self-test failed\n got:', got, '\nwant:', want);
      process.exit(1);
    }
    console.log('client-boundary self-test ok');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--self-test')) selfTest();
  const found = check(join(root, 'apps/portal-web/src'));
  if (found.length) {
    console.error('Server code uses a value exported from a \'use client\' module. Next.js cannot call it on the server:\n');
    for (const f of found) console.error('  ' + f);
    console.error('\nMove the function or constant to a module without \'use client\' and import it from there.');
    process.exit(1);
  }
  console.log('client-boundary: ok');
}
