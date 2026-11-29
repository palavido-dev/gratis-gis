// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Test-only tripwire for queries on tables that carry an org id.
//
// While the isolation suite runs in multi mode, every Prisma query on
// such a table made inside an org context is checked, as the database
// lock would check it later:
//   - it must filter by org id, or by a key that names one row (an id
//     or another unique column), or by a relation that holds an org id;
//   - an org id it names must be the context's org id.
// A query that does neither is recorded with the line that made it. The
// suite then fails on any record that is not in tripwire-allow.ts.
//
// It reads prisma/schema.prisma for the table list, so a new table with
// an org id is covered the day it is added. It wraps the delegates of
// one PrismaService instance (and the `tx` of its callback
// transactions); it never touches production code paths.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { currentTenant, type TenantContext } from '../common/tenant-context.js';

export type TableInfo = {
  model: string;
  /** Name on the Prisma client: `item`, `orgAiProvider`. */
  delegate: string;
  /** SQL table name from @@map, or the snake-cased model name. */
  table: string;
  hasOrgId: boolean;
  /** Single fields that name one row: a lone @id or @unique. */
  keys: Set<string>;
  /** Compound keys (@@unique, @@id): all fields of a group must be present. */
  groups: string[][];
};

export type Violation = {
  model: string;
  operation: string;
  reason: string;
  /** First stack frame outside this file and node_modules, `path:line`. */
  site: string;
  where: string;
};

const snake = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

/** The models of a Prisma schema, from its text. */
export function parseSchema(text: string): TableInfo[] {
  const out: TableInfo[] = [];
  for (const m of text.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const [, model, body] = m as unknown as [string, string, string];
    const keys = new Set<string>();
    const groups: string[][] = [];
    let hasOrgId = false;
    for (const line of body.split('\n')) {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('@@')) continue;
      const field = /^(\w+)\s+\S+/.exec(t)?.[1];
      if (!field) continue;
      if (field === 'orgId') hasOrgId = true;
      if (/@id\b|@unique\b/.test(t)) keys.add(field);
    }
    for (const g of body.matchAll(/@@(?:unique|id)\(\s*\[([^\]]*)\]/g)) {
      const parts = (g[1] ?? '')
        .split(',')
        .map((f) => f.trim())
        .filter(Boolean);
      if (parts.length === 1) keys.add(parts[0]!);
      else if (parts.length > 1) groups.push(parts);
    }
    const map = /@@map\("(\w+)"\)/.exec(body)?.[1];
    out.push({
      model,
      delegate: model[0]!.toLowerCase() + model.slice(1),
      table: map ?? snake(model),
      hasOrgId,
      keys,
      groups,
    });
  }
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Date);

/** Strings an org id filter names: `x`, `{ equals: x }`, `{ in: [x] }`. */
function orgIdsNamed(v: unknown): string[] | null {
  if (typeof v === 'string') return [v];
  if (isObj(v)) {
    if (typeof v.equals === 'string') return [v.equals];
    if (Array.isArray(v.in)) return v.in.filter((x): x is string => typeof x === 'string');
  }
  return null;
}

/**
 * Whether `where` limits the query to one org or one row. Returns
 * `wrongOrg` when it names an org id other than `orgId`.
 */
export function scopeOf(
  where: unknown,
  table: TableInfo,
  orgId: string,
): { scoped: boolean; wrongOrg: string | null; unreadableOrg: boolean } {
  let wrongOrg: string | null = null;
  let unreadableOrg = false;
  const walk = (w: unknown, depth: number): boolean => {
    if (!isObj(w) || depth > 4) return false;
    let scoped = false;
    for (const [k, v] of Object.entries(w)) {
      if (k === 'AND') {
        const parts = Array.isArray(v) ? v : [v];
        if (parts.some((p) => walk(p, depth + 1))) scoped = true;
      } else if (k === 'OR') {
        const parts = Array.isArray(v) ? v : [];
        if (parts.length > 0 && parts.every((p) => walk(p, depth + 1))) scoped = true;
      } else if (k === 'NOT') {
        // A negation never limits to one org or one row.
      } else if (k === 'orgId' || k === 'org_id') {
        const named = orgIdsNamed(v);
        if (named && named.length > 0) {
          const bad = named.find((o) => o !== orgId);
          if (bad !== undefined) wrongOrg = bad;
          scoped = true;
        } else if (v !== undefined && v !== null) {
          // `not`, `notIn`, `gt`, `contains`: reads other orgs, or cannot be told.
          unreadableOrg = true;
        }
      } else if (table.keys.has(k) && v !== undefined && v !== null) {
        scoped = true;
      } else if (isObj(v)) {
        // A compound key (`itemId_layerIndex: {...}`) or a relation
        // filter (`item: { orgId }`).
        if (
          table.groups.some(
            (g) => g.join('_') === k && g.every((f) => v[f] !== undefined && v[f] !== null),
          )
        ) {
          scoped = true;
          // The org id inside a whole compound key is checked like a
          // flat one: `orgId_type_channel: { orgId: B, ... }` read from
          // org A's context is org B's row (#902 review).
          for (const f of ['orgId', 'org_id']) {
            const inner = v[f];
            if (inner === undefined || inner === null) continue;
            const named = orgIdsNamed(inner);
            if (named && named.length > 0) {
              const bad = named.find((o) => o !== orgId);
              if (bad !== undefined) wrongOrg = bad;
            } else {
              unreadableOrg = true;
            }
          }
        } else if (walk(v, depth + 1)) {
          scoped = true;
        }
      }
    }
    // A compound key counts only when every field of it is present.
    for (const g of table.groups) {
      if (g.every((f) => w[f] !== undefined && w[f] !== null)) scoped = true;
    }
    return scoped;
  };
  const scoped = walk(where, 0);
  return { scoped, wrongOrg, unreadableOrg };
}

const WHERE_OPS = new Set([
  'findMany',
  'findFirst',
  'findFirstOrThrow',
  'count',
  'aggregate',
  'groupBy',
  'updateMany',
  'updateManyAndReturn',
  'deleteMany',
  'update',
  'delete',
  'upsert',
]);
const CREATE_OPS = new Set(['create', 'createMany', 'createManyAndReturn']);

/** Why a query breaks the rule, or null. Only org contexts are checked. */
export function inspectQuery(
  table: TableInfo,
  operation: string,
  args: unknown,
  ctx: TenantContext | undefined,
): string | null {
  if (ctx?.kind !== 'org') return null;
  const a = isObj(args) ? args : {};
  if (WHERE_OPS.has(operation)) {
    const { scoped, wrongOrg, unreadableOrg } = scopeOf(a.where, table, ctx.orgId);
    if (unreadableOrg) return 'org filter the tripwire cannot read (only equals or in count)';
    if (wrongOrg !== null) return `names org ${wrongOrg}, the context is ${ctx.orgId}`;
    if (!scoped) return 'no org id and no key in where';
    return null;
  }
  if (CREATE_OPS.has(operation) && table.hasOrgId) {
    const rows = Array.isArray(a.data) ? a.data : [a.data];
    for (const r of rows) {
      if (isObj(r) && typeof r.orgId === 'string' && r.orgId !== ctx.orgId) {
        return `writes org ${r.orgId}, the context is ${ctx.orgId}`;
      }
    }
  }
  return null;
}

const SELF = /query-tripwire\.ts/;
function callSite(): string {
  for (const line of (new Error().stack ?? '').split('\n').slice(1)) {
    if (SELF.test(line) || line.includes('node_modules') || line.includes('node:internal'))
      continue;
    const m = /\(?((?:file:\/\/)?[^()]+?:\d+):\d+\)?$/.exec(line.trim());
    if (m) return m[1]!.replace(/^file:\/\//, '').replace(/^.*\/apps\/portal-api\//, '');
  }
  return 'unknown';
}

export type Tripwire = {
  violations(): Violation[];
  /** Count of checked queries, for the "it really ran" assertion. */
  checked(): number;
  /** Tables the tripwire watches. */
  tables: TableInfo[];
  /** Those, plus `organization`, for coverage checks. */
  allTables: TableInfo[];
  stop(): void;
};

type Holder = Record<string, unknown>;

/**
 * Watch `prisma` (a PrismaService or any object with Prisma delegates).
 * `schemaPath` defaults to prisma/schema.prisma under the package.
 */
export function installQueryTripwire(prisma: Holder, opts: { schemaPath?: string } = {}): Tripwire {
  const text = readFileSync(
    opts.schemaPath ?? join(process.cwd(), 'prisma', 'schema.prisma'),
    'utf8',
  );
  // `organization` has no org id column; its own id is the org.
  const tables = parseSchema(text).filter((t) => t.hasOrgId || t.model === 'Organization');
  const seen = new Map<string, Violation>();
  let count = 0;
  let active = true;

  const wrapDelegate = (table: TableInfo, delegate: unknown): unknown =>
    new Proxy(delegate as object, {
      get(target, prop, recv) {
        const value = Reflect.get(target, prop, recv);
        if (typeof prop !== 'string' || typeof value !== 'function') return value;
        const fn = value as (...a: unknown[]) => unknown;
        if (!WHERE_OPS.has(prop) && !CREATE_OPS.has(prop)) return fn.bind(target);
        return (...args: unknown[]) => {
          if (active && table.model !== 'Organization') {
            count++;
            const reason = inspectQuery(table, prop, args[0], currentTenant());
            if (reason) {
              const site = callSite();
              const key = `${table.model}.${prop}@${site}:${reason}`;
              if (!seen.has(key)) {
                seen.set(key, {
                  model: table.model,
                  operation: prop,
                  reason,
                  site,
                  where: JSON.stringify(
                    (args[0] as { where?: unknown } | undefined)?.where ?? null,
                  ).slice(0, 300),
                });
              }
            }
          }
          return fn.apply(target, args);
        };
      },
    });

  const originals = new Map<string, PropertyDescriptor | undefined>();
  const watched = tables.filter((t) => t.model !== 'Organization');
  const wrapHolder = (holder: Holder): Holder =>
    new Proxy(holder, {
      get(target, prop, recv) {
        const value = Reflect.get(target, prop, recv);
        const t = typeof prop === 'string' ? watched.find((x) => x.delegate === prop) : undefined;
        if (t && value) return wrapDelegate(t, value);
        return typeof value === 'function'
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value;
      },
    });

  for (const t of watched) {
    const current = prisma[t.delegate];
    if (!current) continue;
    originals.set(t.delegate, Object.getOwnPropertyDescriptor(prisma, t.delegate));
    Object.defineProperty(prisma, t.delegate, {
      configurable: true,
      get: () => wrapDelegate(t, current),
    });
  }
  const realTransaction = prisma.$transaction as ((...a: unknown[]) => unknown) | undefined;
  if (realTransaction) {
    originals.set('$transaction', Object.getOwnPropertyDescriptor(prisma, '$transaction'));
    Object.defineProperty(prisma, '$transaction', {
      configurable: true,
      writable: true,
      value: (...args: unknown[]) => {
        const first = args[0];
        if (typeof first !== 'function') return realTransaction.apply(prisma, args);
        return realTransaction.call(
          prisma,
          (tx: Holder) => (first as (t: Holder) => unknown)(wrapHolder(tx)),
          ...args.slice(1),
        );
      },
    });
  }

  return {
    violations: () => [...seen.values()],
    checked: () => count,
    tables: watched,
    allTables: tables,
    stop() {
      active = false;
      for (const [name, d] of originals) {
        if (d) Object.defineProperty(prisma, name, d);
        else delete prisma[name];
      }
    },
  };
}
