# Organization isolation tests

The API has a test suite that starts the real application against a
real database with two organizations, A and B, and calls every route
over HTTP. It checks that a user of org B cannot read, list, change,
delete or learn about org A's data.

The files live in `apps/portal-api/src/testing/isolation/`:

| File                          | What it holds                                                        |
| ----------------------------- | -------------------------------------------------------------------- |
| `routes.ts`                   | One entry per route: its class and how it is probed.                 |
| `known-gaps.ts`               | Routes that do not meet their check yet, per tenancy mode.           |
| `routes-coverage.spec.ts`     | Fails when a route is missing from `routes.ts`. Needs no database.   |
| `isolation.multi.pg.spec.ts`  | The probe with `GRATIS_TENANCY=multi`.                               |
| `isolation.single.pg.spec.ts` | The same probe in single mode, the self-hosted default.              |
| `isolation.hosts.pg.spec.ts`  | The multi probe with each org at its own address, plus the address rules. See `org-addresses.md`. |
| `topics.ts`                   | Cases that are not one route: clips, map extents, sockets and so on. |
| `storage-topics.ts`           | Object storage: keys, crafted paths and every storage call, per org. |
| `harness.ts`, `seed.ts`       | Starting the app and creating the two orgs.                          |

## Running it

The two `*.pg.spec.ts` suites need PostgreSQL 17 with PostGIS. Point
`TEST_DATABASE_URL` at a server where the user may create databases.
Each suite creates its own database, applies the migrations, and drops
it at the end.

```bash
cd apps/portal-api
TEST_DATABASE_URL=postgresql://user:pass@localhost:5432/postgres \
  NODE_OPTIONS=--experimental-vm-modules npx jest src/testing/isolation
```

Without `TEST_DATABASE_URL` the two suites are skipped and say so in
their title. CI sets `REQUIRE_PG_SPECS=1`, which turns a skip into a
failure. The whole run takes well under a minute.

Sign-in does not need Keycloak. The suite signs its own tokens with a
key made for the run, and the real auth guard checks them, so `@Public`
handling, API keys and the claims sync are the real code. The Keycloak
admin API is an in-memory stand-in, and the app cannot make outside
HTTP calls.

Object storage is the real `StorageService` with an in-memory S3
client behind it (`src/testing/memory-s3.ts`), so key building, the
owner check and the usage ledger run as in production. A topic that
uploads writes the bytes with `memoryS3Of(storage).put(key, ...)`,
where the browser's presigned PUT would put them.

## Query tripwire and seed coverage (multi mode)

Two more checks run inside the multi-mode suite, ahead of the database
lock that row-level security adds later.

**Query tripwire** (`src/testing/query-tripwire.ts`). While the suite
runs, every Prisma query on a table that carries an org id, made inside
an org context, must either filter by org id or by a key that names one
row (an id or another unique column, or a relation that holds an org
id), and an org id it names must be the context's org id. A query that
does neither is recorded with the line that made it, and the last test
of the suite fails on any record that is not in `tripwire-allow.ts`.
Each allow entry carries the reason. An entry that no query matches any
more also fails, so the list only shrinks. The table list is read from
`prisma/schema.prisma`, so a new table with an org id is covered when it
is added. Queries in system and anonymous contexts are not checked.

The entries today fall into three groups: public catalogs read by a
signed-in caller of another org (safe now: the `item` policy lets such a
read see only the caller's org plus other orgs' public items),
install-wide operator routes and sweeps
(they must run as system work before the policies go on), and lookups
keyed by an item id the route checked first (add the org id to the
filter).

**Seed coverage** (`seed-coverage.ts`). Right after seeding, every table
that carries an org id must hold rows for both org A and org B, so a
list probe cannot pass on an empty table. `seed.ts` inserts one inert
row per table for the tables the API does not fill by itself. A table
the seed cannot fill goes in `EMPTY_TABLE_REASONS` with the reason.

## Nightly feature audit

Feature rows (`observation`) stay outside the database lock. A nightly
job (`maintenance/feature-audit.service.ts`, 4:10 UTC, leader only,
multi mode only) reads the rows written since its last run, re-reading
the last two hours so a slow commit is not missed, and records a
`feature_audit.flag` event in the org's admin audit log for:

- a layer that names no item (filed under the author's org),
- a layer whose item has been in the trash longer than the retention
  window,
- rows written by a user of another org than the layer's item, with no
  share on the layer for that user or one of their groups.

Authors that are not user ids (the OpenStreetMap importer writes
`osm-bot`) are logged and never flagged. A flag is recorded once per
layer and author. The first run looks back 7 days. An import that holds
one transaction open longer than the two-hour overlap can write rows
the audit reads late; this is a check after the fact, not a lock.

## Adding a route

When you add a controller route, `routes-coverage.spec.ts` fails and
prints the route. Add an entry for it to `ROUTES` in `routes.ts`:

```ts
'GET /api/items/:id/widgets': read(),
'POST /api/items/:id/widgets': write({ body: () => ({ name: 'x' }) }),
'GET /api/widgets': list(),
```

Pick the helper that matches what the route does:

- `read()`: reads one thing by id. Org B gets 404 for org A's id, and
  org A's admin gets a 2xx for the same request.
- `write()`: changes something by id. Org B gets 404 and nothing org A
  owns changes. Give a valid `body`, or the probe stops at validation.

For both, org B's 404 must also match, status and body (ids and the
request id left out), what org B gets for ids that do not exist, so
the answer does not tell org B that the id is in use.
- `list()`: lists or searches. The answer to org B holds none of org
  A's ids, names or text, and in multi mode none of org A's public
  items either: those stay readable by id but are never listed.
- `own()`: a write that only acts on the caller's own org, with no id
  from outside it.
- `pub()`: open to signed-out callers for public items only.
- `pubList()`: a public listing or feed named with `?org=<slug>`. With
  no org it answers 404 in multi mode; named for org A it holds none of
  org B's items.
- `op()`: install-wide powers behind `OperatorOrgGuard`.
- `none()`: no org data at all (health, versions, static lists).
- `skip(cls, reason)`: classified but not probed, with the reason.

Path parameters are filled from the seeded fixtures by name (`:id` is
org A's private data layer, `:mapId` its private map, and so on; see
`DEFAULT_PARAMS`). Use `params` to pick another fixture, for example
`params: { id: 'form:private' }`.

If the control call cannot succeed in the test setup (an outside
service, a file that is not in storage), set `control: 'skip'` and say
why in `reason`.

## When a route fails

Run the suite and read the failure: it says what org B got and what
was expected. If the route really lets org B see or change org A's
data, that is a bug. Fix the route, or, if the fix belongs to other
work, add the route to `known-gaps.ts` with the area that owns the fix
and a neutral one-line note. Do not describe how to exploit a gap in
the repository.

A known gap must keep failing. When a fix makes it pass, the suite
fails until you remove the entry, so the list only gets shorter.
