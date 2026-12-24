// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Writes a copy of the migrations in which every
//   CREATE EXTENSION IF NOT EXISTS x [SCHEMA s];
// only runs when the extension is missing.
//
// Why: on Azure Database for PostgreSQL (and similar managed servers) the
// privilege to create an extension is checked before IF NOT EXISTS is
// honoured, so a login that is not in azure_pg_admin is refused even when
// the extension is already installed. infra/init-external-db.sh installs
// the extensions as the administrator; the migrations, which run as the
// table owner, must then skip them.
//
// The migrations in the repository are not changed (an applied migration's
// checksum would no longer match, and `prisma migrate dev` would ask
// developers to reset). The external-database override file runs this
// first and points Prisma at the copy with PRISMA_MIGRATIONS_DIR.
//
// Usage: node guard-extensions.mjs <migrations dir> <output dir>
// Exits 1 if an unguarded CREATE EXTENSION would be left in the copy.
import fs from 'node:fs';
import path from 'node:path';

const [src, dst] = process.argv.slice(2);
if (!src || !dst) {
  console.error('usage: guard-extensions.mjs <migrations dir> <output dir>');
  process.exit(2);
}

const STATEMENT =
  /^([ \t]*)CREATE EXTENSION IF NOT EXISTS[ \t]+("?)([A-Za-z0-9_-]+)\2(?:[ \t]+SCHEMA[ \t]+("?)([A-Za-z0-9_]+)\4)?[ \t]*;[ \t]*$/gm;

const MARK = 'gg_ext';

function guard(sql) {
  return sql.replace(STATEMENT, (_m, indent, _q, name, _q2, schema) => {
    const create = `CREATE EXTENSION "${name}"${schema ? ` SCHEMA "${schema}"` : ''}`;
    // A missing extension is created if this login may (a superuser, or a
    // server that allows it). If it may not, say what to do, instead of the
    // server's own message about trusted extensions.
    return (
      `${indent}DO $${MARK}$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = '${name}') THEN ` +
      `BEGIN ${create}; ` +
      `EXCEPTION WHEN insufficient_privilege THEN ` +
      `RAISE EXCEPTION 'extension % is not installed and this login may not create it. Run infra/init-external-db.sh as the server administrator first (docs/cloud/external-database.md).', '${name}' USING ERRCODE = '42501'; ` +
      `END; END IF; END $${MARK}$;`
    );
  });
}

// A CREATE EXTENSION left anywhere outside a comment (or one of the blocks
// above) would need the privilege again, so refuse to continue rather than
// fail on a server. Searches the whole text, not only line starts.
function leftover(sql) {
  const code = sql
    .replace(new RegExp(`\\$${MARK}\\$[\\s\\S]*?\\$${MARK}\\$`, 'g'), '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--[^\n]*/g, '');
  return code.match(/\bCREATE\s+EXTENSION\b[^;]*/gi) ?? [];
}

// The output directory is emptied first; never do that to the input or
// to a directory that holds it.
const absSrc = path.resolve(src);
const absDst = path.resolve(dst);
if (absSrc === absDst || absSrc.startsWith(absDst + path.sep)) {
  console.error('the output directory must not be, or contain, the migrations directory');
  process.exit(2);
}
fs.rmSync(dst, { recursive: true, force: true });
fs.mkdirSync(dst, { recursive: true });
let changed = 0;
let bad = 0;
for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
  const from = path.join(src, entry.name);
  const to = path.join(dst, entry.name);
  if (!entry.isDirectory()) {
    fs.copyFileSync(from, to);
    continue;
  }
  fs.mkdirSync(to);
  for (const f of fs.readdirSync(from)) {
    const file = path.join(from, f);
    if (f !== 'migration.sql') {
      fs.copyFileSync(file, path.join(to, f));
      continue;
    }
    const before = fs.readFileSync(file, 'utf8');
    const after = guard(before);
    if (after !== before) changed++;
    for (const line of leftover(after)) {
      console.error(`unguarded in ${entry.name}: ${line.trim().replace(/\s+/g, ' ')}`);
      bad++;
    }
    fs.writeFileSync(path.join(to, f), after);
  }
}
if (bad) process.exit(1);
console.log(`guard-extensions: ${changed} migration file(s) changed, copy at ${dst}`);
