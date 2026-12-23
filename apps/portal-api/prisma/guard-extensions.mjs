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

function guard(sql) {
  return sql.replace(STATEMENT, (_m, indent, _q, name, _q2, schema) => {
    const create = `CREATE EXTENSION "${name}"${schema ? ` SCHEMA "${schema}"` : ''}`;
    return (
      `${indent}DO $gg_ext$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = '${name}') ` +
      `THEN ${create}; END IF; END $gg_ext$;`
    );
  });
}

// A CREATE EXTENSION statement left outside a comment would need the
// privilege again, so refuse to continue rather than fail on a server.
function leftover(sql) {
  return sql
    .split(/\r?\n/)
    .filter((line) => /^\s*CREATE\s+EXTENSION\b/i.test(line));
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
      console.error(`unguarded in ${entry.name}: ${line.trim()}`);
      bad++;
    }
    fs.writeFileSync(path.join(to, f), after);
  }
}
if (bad) process.exit(1);
console.log(`guard-extensions: ${changed} migration file(s) changed, copy at ${dst}`);
