# Raw SQL inventory

Every hand-written SQL call site in `apps/portal-api/src` (test files and
`src/testing/` left out), with the tables it touches, where the id it
filters by comes from, and the check that makes it safe.

This is the RB-02 audit. RB-06 (database roles and row-level security)
builds on it.

- Generated against `main` at v1.7.0 plus one commit, and kept up to
  date since. Line numbers come from `node scripts/check-raw-sql.mjs
  --list`; the file and function stay the useful key.
- `node scripts/check-raw-sql.mjs` counts the same sites per file and
  fails CI when the counts move or when a row's `file:line` no longer
  holds a site of its kind. See "Keeping this up to date" at the end.

## Totals

**456 sites** in 90 files. The guard counts the same 456.

| Kind | Sites | What it is |
| --- | ---: | --- |
| `prisma` | 373 | `.$queryRaw`, `.$executeRaw`, `.$queryRawUnsafe`, `.$executeRawUnsafe` calls |
| `pg` | 60 | node-postgres calls on connections outside Prisma (`client.query`, `admin.query`, `writer.query`, the CopyWriter `this.query<>` passthrough) |
| `raw` | 23 | `Prisma.raw(...)` fragments, which put text into SQL unescaped |

| Class | Sites |
| --- | ---: |
| item-scoped | 228 |
| system | 136 |
| external | 9 |
| org-scoped | 29 |
| user-scoped | 0 |
| UNVERIFIED | 0 |
| GAP | 0 |

The runbook's figure of 176 was a plain text count. 19 of those matches
are comments or type declarations (for example
`Pick<PrismaService, '$queryRawUnsafe'>`), which leaves 157 real Prisma
calls. The runbook did not count node-postgres calls or `Prisma.raw`.

`Prisma.sql` fragments are not counted on their own. Every fragment in
the tree is executed through one of the counted `prisma` sites (most go
through `engine/data-layer.ts`, plus `common/closed-geo-limit.ts`,
which builds geo limit predicates as parameters). `Prisma.join` and
`Prisma.empty` only combine fragments.

## Findings

The audit found two places where a read or a stored value was not held to
the caller's organization. Both were on older code paths and both are
fixed (#800). A default self-hosted install has one organization, where
neither applied.

- **F-1, fixed.** The item-level GeoJSON read and the derived layer read
  now resolve a clip boundary with the same rule as the v3 feature
  routes: the boundary applies when the caller can read it or it is in
  the layer's organization. The rule lives in `items/clip-boundary.ts`.
  Sites: rows 38 and 189.
- **F-2, fixed.** The stored extent refresh only uses referenced items
  from the same organization as the map or editor, or public ones, and
  the refresh after a layer write follows references under the same rule.
  Site: row 177.

Follow-ups, not yet done:

- The housekeeping extent recompute keeps same-organization references
  only, with no exception for public items, so it can differ from the
  refresh for a public layer in another organization.
- Map save stores layer ids as given and does not check that the author
  can read them.

### Not findings, but RB-06 must handle them

- **Connections outside the Prisma pool.** These do not go through
  `PrismaService` and will not get a per-request org stamp from a
  wrapped pool:
  - `engine/copy-writer.ts`: opens its own `pg.Pool` from `DATABASE_URL`
    and writes tenant feature rows (COPY, deletes, `item` row locks).
    The import paths (`IngestController` import route,
    `ImportJobsWorker`) must stamp the org on this connection too.
  - `engine/tile-cache.service.ts`: one long-lived `LISTEN` client. Must
    not be stamped per request.
  - `cron/leader-election.service.ts`: one long-lived client holding an
    advisory lock. Must not be stamped per request.
  - `maintenance/collation-refresh.ts`: CLI with its own admin client.
  - `postgis-live/*`: customer databases, not ours (class `external`).
- **Cross-org on purpose inside a user request.** These run while a
  normal user's request is in flight, not in a worker, and need
  `runAsSystem` (RB-00) or they will quietly see only one org under RLS:
  `admin/resource-quota.service.ts` (`reserve`, deletes stale holds of
  every org), `storage/key-ownership.ts` (`isKeyReferencedElsewhere`,
  may delete an object another org still references if it only sees one
  org), `items/items.service.ts` (`spliceFromLandingFeatured`,
  `spliceFromFolders`), and `analysis/analysis-target-stamp.ts` when
  called from `AnalysisService`.
- **`runAsSystem` does not exist yet.** RB-00 has not merged, so no
  `system` site can be confirmed to run in it. Every `system` row below
  is a place that needs it.
- **Feature rows have no org column.** Every `item-scoped` statement on
  `observation` relies on the `data_layer:<itemId>:<layerId>` scope and
  the caller's item check. RLS on `observation` is RB-06 stage 3.

## Access chains

Item-scoped rows name one of these chains. Each starts at a controller
or worker and ends at the SQL with the same item id.

- **CH-V3R** (v3 reads, signed in). `DataLayerFeaturesController`
  routes under `/items/:id/layers/:layerId/` (`features`,
  `features-page`, `aggregate`, `features-search`, `selection-extent`,
  `filtered-extent`, `tile/:z/:x/:y.mvt`, `tilejson.json`, `delta`,
  `geojson`, `csv`, `geoparquet`) call
  `assertV3Layer(user, itemId, layerId, 'read')` (directly or through
  `buildScopedReadOpts`). That runs `ItemsService.get(user, itemId)`
  (`SharingService.canRead`, 404 when unreadable or trashed) and
  `SharingService.featureScopeFor`. The same `itemId` and `layerId` go to
  `DataLayerFeaturesService.<method>`, then `DataLayerEngine.<method>`,
  which builds `scope = dataLayerScope(itemId, layerId)`.
- **CH-V3W** (v3 writes). Same controller, `POST features`,
  `POST features/calculate-field`, `PATCH features/:fid`,
  `DELETE features/:fid`, `DELETE sync-conflicts/:conflictId`:
  `assertV3Layer(..., 'write')` adds `ItemsService.assertCanEdit` and
  `assertLayerEditingEnabled`, and the edit share scope.
- **CH-VIA** (relate filter, `?via=`). Signed in: `resolveVia` runs
  `assertV3Layer(user, parentItemId, parentLayerId, 'read')` and refuses
  row-scoped parents. Public: `resolvePublicVia` requires the parent to
  be `access = 'public'`, live, and a `data_layer`.
- **CH-PUB** (anonymous). `PublicController` routes under
  `/public/items/:id/layers/:layerId/` load the item with
  `findFirst({ id, type: 'data_layer', access: 'public', deletedAt: null })`
  and apply the owner's public boundary. Public OGC features and tiles
  (`resolvePublicCollection`, `resolvePublicTileset`) use the same gate.
- **CH-OGC** (signed in OGC API). `AuthedOgcFeaturesController.resolveCollection`
  runs `ItemsService.get` and the share scope, then calls the v3 service
  with that item id.
- **CH-SVC** (internal reads after a check). `AnalysisService` zonal
  stats (`items.get(user, zoneItemId)` + `featureReadScope`),
  `AiFeaturesService` (`items.get` + `featureScopeFor`), attachment
  routes (`assertAttachmentAccess` runs `items.get`, `assertCanEdit` for
  writes).
- **CH-NEW** (writes into an item the caller just made).
  `OsmSaveAsLayerService`, `DrawingsPromoteService` and AGO hosted
  feature import call `ItemsService.create(user, ...)` and write into the
  returned id.
- **CH-FORM** (form submission mirror). `FormsService.assertMirrorTarget`
  requires the linked layer to be a live `data_layer` in the form's org
  that the form owner can edit.
- **CH-IMP** (bulk import). `POST /items/:id/layers/:layerId/import`
  (`IngestController`) and the async import enqueue
  (`ImportJobsController`) both run `ItemsService.get` and
  `assertCanImportAllRows` (edit, and no row or area limit). The worker
  then trusts `job.itemId` from the row it claimed.
- **CH-SAMPLES**. `SamplesService` seeds sample items it created.
- **CH-LEG** (legacy `fs_<id>` routes). `FeaturesController`
  (`/items/:id/features`) uses `requireReadAccess` (`ItemsService.get`,
  not v3, table exists), `requireEditAccess` (adds `canEdit`) and
  `requireEditAccessAndProvision`, then `scopeFor` for row and area
  limits. `RelationshipsController` requires `canAdmin` on both parent
  and child. `IngestController` `POST /items/:id/ingest` runs
  `ItemsService.get` + `canEdit` + `assertNotV3DataLayer`.

Bulk paths: the list decorators in `ItemsService.queryListRows` and
`PublicController.publicItemsFor` take arrays of ids, and every id in
them came out of a query that already applied visibility
(`visibleWhere(user)`, or `orgId` plus `access = 'public'`). Feature id
arrays (`entityIds`, `featureIds`) are always matched inside a checked
scope, so an id from another layer matches nothing.

## Legacy `fs_<id>` tables

`features/features.service.ts` keeps one table per legacy data layer,
named `fs_<item id without dashes>`. Names are built by `toTableName`
from a strict UUID regex.

Routes that still reach them:

- `/items/:id/features`: list, append, `POST import`, get one, history,
  `PATCH`, `DELETE`, related list and create (`FeaturesController`).
- `POST /items/:id/relationships` (`addParentKeyColumn`, `tableExists`).
- `POST /items/:id/ingest` (`provisionTable`, `replaceAll`, `stats`).
- `GET /items/:id/geojson` for an item with `storageType: 'postgis'` and
  no `version: 3` (`ItemsService.getGeoJson`), including analysis zones
  that fall back to it.
- Purge: `ItemsService.tearDownItemBackingStorage` drops the table.

Can data still be in them? Yes:

- Migration `20260507230000_drop_fs_tables` backfilled and dropped only
  the v3 per-layer tables (`fs_<32hex>_<suffix>`). It says in its header
  that the v2 single tables (`fs_<32hex>`) are not touched.
- New ones can still be created today. `ItemsService.create` does not
  force `version: 3` on a `data_layer`, and both `POST .../features/import`
  and `POST /items/:id/ingest` provision a table for any data layer that
  is not v3.
- Whether a given install has rows there can only be told on that
  database:
  `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename ~ '^fs_[0-9a-f]{32}$'`
  and items with `data_json->>'storageType' = 'postgis'` and
  `data_json->>'version'` not `'3'`.

Why it matters for Cloud: these tables have no org column, they are
created at runtime by the API's own role (which under RB-06 should not
have `CREATE` on the schema), and no row-level policy can cover a table
that does not exist yet.

Recommendation (decision for a human):

- Keep them for self-hosted installs until their data is moved.
- In `multi` mode, return 404 from the legacy routes and refuse to
  create a `data_layer` without `version: 3`. Small change, closes the
  runtime DDL path.
- Then a migration that backfills `fs_<32hex>` rows into `observation`
  (the same approach `20260507230000` took for v3) and converts those
  items to v3, after which `FeaturesService`, `FeaturesController`, the
  relationships routes and the legacy branch of `getGeoJson` can go.
- `FeaturesService.dropTable` has no caller and can be removed any time.

## Database objects RB-06 needs to know about

From `apps/portal-api/prisma/migrations` and `infra/`.

| Object | Kind | Where | Note for RB-06 |
| --- | --- | --- | --- |
| (none) | `SECURITY DEFINER` function | n/a | No function is declared `SECURITY DEFINER`. All run as the caller. |
| (none) | view or materialized view | n/a | No views. |
| `observation_notify_written()` + trigger `observation_notify_written` | `AFTER INSERT` row trigger on `observation` | `20260903150000_observation_notify_trigger` | Calls `pg_notify('gg_observation_written', scope)`. Runs as the inserting role. Cloned onto every partition, including ones pg_partman makes later. |
| `analysis_job_lease_guard()` + trigger `analysis_job_lease_guard` | `BEFORE UPDATE` trigger on `analysis_job` | `20261108120000_analysis_job_claim_token` | Fences stale workers by claim token. Runs as the updating role. |
| `gg_record_dismissed_seed_kind()` + trigger `item_record_dismissed_seed_kind` | `AFTER DELETE` trigger on `item` | `20261113131000_org_dismissed_seed_kinds` | Updates `organization` for `OLD.org_id`. Under RLS the deleting session must be allowed to update its own org row, or the trash purge cron must run as system. |
| `gg_expr_num`, `gg_expr_bool`, `gg_expr_ts`, `gg_expr_ts_text`, `gg_expr_list`, `gg_expr_month_diff` | SQL helper functions | `20261124090000_expression_functions` | Pure, no table access. `app` role needs `EXECUTE`. |
| `gg_try_timestamptz`, `gg_try_int` | plpgsql helper functions | `20261112190500_safe_text_casts` | Pure. `EXECUTE` grant. |
| `area_of_interest` | table with no `org_id` | `20261124130000_area_of_interest` | What's Here areas (#796), shared across orgs by design: shapes only, content addressed, pruned after a week unused. Needs no org policy; the `app` role needs SELECT, INSERT, UPDATE and DELETE. |
| `feature_oid`, `feature_oid_scope` | tables with no `org_id` | `20261125140000_feature_oid` | Integer ObjectIDs for the FeatureServer interface. Keyed by scope (`data_layer:<itemId>:<layerId>`), which names an org's item, so an org policy would join through `item`. Every read is by a scope the caller was already checked for. The `app` role needs SELECT, INSERT and DELETE, and USAGE on `feature_oid_oid_seq`. |
| `feature_search_field`, `feature_search` | tables with no `org_id` | `20261209100000_feature_search` | Searchable fields per layer scope and the latest value of each, behind one shared trigram index; replaces the per-layer partial indexes on `observation`. Keyed by scope like `feature_oid`, no policy, every read is by a scope the caller was already checked for. The `app` and `system` roles get SELECT, INSERT, UPDATE and DELETE from the default privileges. |
| `observation_sync_feature_search()` + trigger `observation_sync_feature_search` | `AFTER INSERT` row trigger on `observation` | `20261209100000_feature_search` | Keeps `feature_search` in step with every write to a scope that has a registered field. Runs as the inserting role. Cloned onto every partition. |
| `observation_assign_oid()` + trigger `observation_assign_oid` | `AFTER INSERT` row trigger on `observation` | `20261125140000_feature_oid` | Numbers a data layer feature on its first non-delete write. Runs as the inserting role, which therefore needs INSERT on `feature_oid` and the sequence. Cloned onto every partition. |
| `featureserver_layer` | table with no `org_id` | `20261126100000_featureserver_layer` | FeatureServer layer numbers per item. Holds item and layer ids only, no feature data. Written by FeatureServerAccessService after the caller's read check; removed in item teardown (row 135). |
| `pg_temp.gg_sanitize_id` | temp function | `20260507230000_drop_fs_tables` | Migration only, gone after the session. |
| `pg_partman` extension in schema `partman`; `create_parent('public.observation', ...)` monthly on `tx_time` | partitioning | `20260508081000_partition_observation_table`, `20260726150000_observation_partman_premake_tuning` | New partitions are created by the owner. Policies on the parent apply to queries through the parent only. |
| `partman.run_maintenance_proc()` from `maintenance/partition-maintenance.service.ts` | maintenance | the API's own connection | Replaces the `pg_partman_bgw` worker, which is no longer loaded (#758). Single mode runs as the one login. In multi mode neither restricted login can do it, so it runs on the table owner's own connection (`MIGRATE_DATABASE_URL`). |
| `partman.part_config`, `partman.show_partitions`, `partman.show_partition_info` | reads | `maintenance/partition-runway.service.ts`, `infra/postgres/partition-runway.sql` | The `app` role needs `USAGE` on schema `partman` and `SELECT` on `part_config`, or the hourly check reports nothing. |
| `pg_repack` | mentioned only | `20260510210000_observation_orphan_cleanup` (comment) | Not installed or called by the code. Operators may run it by hand as the owner. |
| `ALTER ROLE current_user SET statement_timeout` | role setting | `20260518150000_app_role_statement_timeout` | Applies to the migrating role only. `gratisgis_app` needs the same setting, or API queries lose their 30 s cap. |
| `GRANT USAGE ON SCHEMA tiles TO CURRENT_USER` | grant | `infra/init-prod-db.sql` | `gratisgis_app` needs it too if it reads `tiles`. |

## Inventory

Classes:

- **item-scoped**: filtered by an item id or `data_layer:` scope that
  the caller checked. The check or chain is named.
- **org-scoped**: filtered by `org_id` from the caller's user.
- **user-scoped**: filtered by the caller's own user id. (`storage/key-ownership.ts` `withLargeGrantLock` only.)
- **system**: cron, worker, queue claim, migration helper, metrics,
  health, or SQL that reads no table at all (pure PostGIS on bound
  values, session settings, advisory locks). Must run in `runAsSystem`
  once RB-00 lands, and must not return other orgs' rows to a user.
- **external**: runs against a customer's own PostGIS server, not the
  portal database. Out of reach for RLS; the item check is named.
- **GAP**: reads or writes data the caller has not been checked for.
- **UNVERIFIED**: could not prove a check either way.

Session setting rows (`SET LOCAL`, `BEGIN`, `COMMIT`) take the class of
the statement they set up.

| # | Site | Kind | Function | Tables | Id comes from | Class | Check or chain |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `admin/diagnostics.service.ts:68` | prisma | `bundle` | none (SELECT 1) | none | **system** | Health probe inside the org admin diagnostics bundle. Returns ok or error only. |
| 2 | `admin/housekeeping-schedule.service.ts:295` | prisma | `runOnce` | none (advisory lock) | constant lock key | **system** | Housekeeping cron, leader only. |
| 3 | `admin/housekeeping.service.ts:621` | prisma | `largeItems` | item, user | `user.orgId` | **org-scoped** | `WHERE i.org_id = ${orgId}`. HousekeepingController `large-items`, org admin. |
| 4 | `admin/housekeeping.service.ts:768` | prisma | `largestTables` | pg_class, pg_namespace (catalog) | none | **system** | Install-wide. `OperatorOrgGuard` (operator org only). |
| 5 | `admin/housekeeping.service.ts:840` | prisma | `largestDataLayers` | observation (L845); pg_inherits, pg_stat_user_tables (L860) | none in SQL; rows filtered by `item.orgId === orgId` in code | **system** | Install-wide top 50 scopes, then filtered to the caller org in code. `OperatorOrgGuard`. In multi mode a small org can see an empty list (correctness, not a leak). |
| 6 | `admin/housekeeping.service.ts:855` | prisma | `largestDataLayers` | observation (L845); pg_inherits, pg_stat_user_tables (L860) | none in SQL; rows filtered by `item.orgId === orgId` in code | **system** | Install-wide top 50 scopes, then filtered to the caller org in code. `OperatorOrgGuard`. In multi mode a small org can see an empty list (correctness, not a leak). |
| 7 | `admin/housekeeping.service.ts:968` | prisma | `queryDatabaseSize` | none (pg_database_size) | none | **system** | Storage metrics, `OperatorOrgGuard`. |
| 8 | `admin/housekeeping.service.ts:1033` | prisma | `expiringShares` | item_share, item, user, group | `user.orgId` | **org-scoped** | `WHERE i.org_id = ${orgId}`. HousekeepingController `expiring-shares`. |
| 9 | `admin/housekeeping.service.ts:1399` | prisma | `referencedStorageKeys` | item, item_data_snapshot, analysis_job, others | none | **system** | Orphan object sweep, install-wide on purpose. Returns a key set, never rows to a user. |
| 10 | `admin/readiness.service.ts:112` | prisma | `pingDatabase` | none (SELECT 1) | none | **system** | Readiness probe. |
| 11 | `admin/resource-quota.service.ts:43` | prisma | `reserve` | none (advisory lock, L38); storage_reservation, import_job (L42) | none: deletes stale holds of every org | **system** | Cross-org cleanup on purpose, but it runs inside a user request (upload or import reservation). Returns nothing to the user. Needs `runAsSystem` under RB-06. |
| 12 | `admin/resource-quota.service.ts:47` | prisma | `reserve` | none (advisory lock, L38); storage_reservation, import_job (L42) | none: deletes stale holds of every org | **system** | Cross-org cleanup on purpose, but it runs inside a user request (upload or import reservation). Returns nothing to the user. Needs `runAsSystem` under RB-06. |
| 13 | `analysis/analysis-bridge.worker.ts:121` | prisma | `reclaimStaleJobs` | analysis_job | none (stale lease sweep) | **system** | Analysis bridge worker. |
| 14 | `analysis/analysis-bridge.worker.ts:174` | prisma | `reclaimStaleJobs` | analysis_job | none (stale lease sweep) | **system** | Analysis bridge worker. |
| 15 | `analysis/analysis-target-stamp.ts:84` | prisma | `stampAnalysisTargetFailed` | item | target item id from the analysis job row | **system** | Called by the analysis worker (job row) and by AnalysisService right after it created the target item for the caller. Writes a failure hint only. |
| 16 | `area-of-interest/area-of-interest.service.ts:163` | prisma | `register` | none (PostGIS on bound values) | none | **system** | What's Here area resolve (#796): union, make valid, buffer the caller's own shape. Reads no table. Public endpoint; input size checked first. |
| 17 | `area-of-interest/area-of-interest.service.ts:213` | prisma | `register` | area_of_interest (INSERT ... ON CONFLICT) | hash of the org and the resolved shape; the org is the caller's, the host's, or the public item's | **org-scoped** | Stores a shape tagged with the org it counts against (many-org mode; none in single mode). Runs as that org, so the lock's `WITH CHECK` holds it to that org's rows. |
| 17a | `area-of-interest/area-of-interest.service.ts:245` | prisma | `prune` | area_of_interest (DELETE) | none (expiry by time) | **system** | Drops shapes unused for a week, or never read back after six hours, for every org and for rows with no org. Runs as system. |
| 17b | `area-of-interest/area-of-interest.service.ts:256` | prisma | `pruneOrg` | area_of_interest (DELETE) | the org id from the caller's context | **org-scoped** | The same expiry limited to one org, so an org at its own ceiling frees room first. |
| 17c | `area-of-interest/area-of-interest.service.ts:286` | prisma | `assertRoom` | area_of_interest (count and size, read only) | the hash of the shape being registered | **system** | Whole-table ceiling for rows with no org (single mode). Counts every row, so it runs as system and returns only a count. |
| 17d | `area-of-interest/area-of-interest.service.ts:313` | prisma | `assertOrgRoom` | area_of_interest (count and size, read only) | the org id from the caller's context | **org-scoped** | Per-org ceiling: rows and bytes this org already holds. |
| 17e | `area-of-interest/area-of-interest.service.ts:355` | prisma | `touch` | area_of_interest (UPDATE of last_used_at) | the area id from the request (32 hex characters), and the org of the caller or of the public layer | **org-scoped** | Marks a shape used, only when it belongs to the org the caller is acting for. Another org's id reads as expired. |
| 17f | `area-of-interest/area-of-interest.service.ts:396` | prisma | `resolve` | area_of_interest (read one column) | the area id from the request (32 hex characters) | **system** | A signed-out reader's What's Here read: finds the org that saved the area, returns only that org id. The id is a 128 bit hash over the org and the shape. |
| 17g | `area-of-interest/area-of-interest.service.ts:403` | prisma | `resolve` | area_of_interest (read shape and size) | the area id, read as the org that saved it | **org-scoped** | Reads the one row as its own org and nothing else runs as that org. The shape goes to the aggregate engine instead of the engine reading the table. |
| 18 | `backup/backup.service.ts:1804` | prisma | `appliedMigrations` | _prisma_migrations | none | **system** | Backup metadata. |
| 19 | `cron/leader-election.service.ts:221` | pg | `tryAcquire` | none (pg_try_advisory_lock) | constant lock key | **system** | Own long-lived `pg.Client`, outside the Prisma pool. |
| 20 | `cron/leader-election.service.ts:264` | pg | `reconcile` | none (SELECT 1 keepalive) | none | **system** | Same leader client. |
| 21 | `cron/leader-election.service.ts:298` | pg | `teardownClient` | none (pg_advisory_unlock) | constant lock key | **system** | Same leader client. |
| 21a | `cron/job-leader.service.ts:64` | pg | `onModuleDestroy` | none (pg_advisory_unlock) | constant lock key | **system** | Job worker leader client, outside the Prisma pool. |
| 21b | `cron/job-leader.service.ts:121` | pg | `tryAcquire` | none (pg_try_advisory_lock) | constant lock key | **system** | Same job worker leader client. |
| 21c | `cron/job-leader.service.ts:151` | pg | `reconcile` | none (SELECT 1 keepalive) | none | **system** | Same job worker leader client. |
| 22 | `data-layer/features.controller.ts:1827` | prisma | `assertGeometriesInsideLimit` | none (PostGIS on bound values) | none | **system** | Pure computation on request geometries and the caller geo limit. Reads no table. |
| 22a | `data-layer/collector-access-backfill.service.ts:109` | prisma | `run` | item, admin_audit_event | none (no input; matches data collections by type) | **system** | Boot task, leader only. Records the first previous owner on reassigned data collections that have no setter record. Idempotent. |
| 22c | `data-layer/collector-access-backfill.service.ts:84` | prisma | `runMapLayers` | item | none (no input; matches data collections by type) | **system** | Same boot task, own marker; the same statement also runs as migration 20261222170000_collector_map_layers_backfill so it is done before the API takes traffic. Records the map's sublayers on data collections that use a map and have no record. Idempotent. |
| 22b | `data-layer/collector-access-backfill.service.ts:139` | prisma | `runLayers` | item, admin_audit_event | none (no input; matches data layers by type) | **system** | Same boot task, for data layers that have rules and no author record. Idempotent. |
| 23 | `data-layer/search-index-jobs.service.ts:104` | prisma | `claimNext` | search_index_build | none (queue claim) | **system** | Worker claim, `FOR UPDATE SKIP LOCKED`. The statement comes from `common/fair-queue.ts`: oldest first, or organizations taking turns when there are many. |
| 24 | `data-layer/search-index.service.ts:232` | prisma | `reconcileScope` | feature_search_field | item id from `buildForOrg(job.orgId)` item list | **system** | Search index worker. Reads which fields of one layer are registered and whether their fill finished. Items come from `item.findMany({ orgId: job.orgId })`. |
| 25 | `data-layer/search-index.service.ts:246` | prisma | `reconcileScope` | feature_search_field (DELETE) | item id from `buildForOrg(job.orgId)` item list | **system** | Search index worker. Unregisters a field that is no longer searchable, before its values are cleared (migration 20261209100000_feature_search). |
| 28 | `data-layer/search-index.service.ts:249` | prisma | `reconcileScope` | feature_search (DELETE) | item id from `buildForOrg(job.orgId)` item list | **system** | Search index worker. Clears the stored values of that field. |
| 28a | `data-layer/search-index.service.ts:284` | prisma | `fillField` | feature_search_field (INSERT) | item id from `buildForOrg(job.orgId)` item list | **system** | Search index worker. Registers one field of one layer so the write trigger starts maintaining it. |
| 28b | `data-layer/search-index.service.ts:292` | prisma | `fillField` | none (SET LOCAL statement_timeout) | item id from `buildForOrg(job.orgId)` item list | **system** | Search index worker. Per-fill timeout inside the fill transaction. |
| 28c | `data-layer/search-index.service.ts:295` | prisma | `fillField` | feature_search (INSERT ... SELECT from observation) | item id from `buildForOrg(job.orgId)` item list | **system** | Search index worker. Fills one field from the latest version of each feature of one layer. Writes search values only, returns nothing. |
| 28d | `data-layer/search-index.service.ts:311` | prisma | `fillField` | feature_search_field (UPDATE) | item id from `buildForOrg(job.orgId)` item list | **system** | Search index worker. Marks the fill finished. |
| 28e | `data-layer/search-index.service.ts:337` | prisma | `waitForRunningWriters` | none (pg_current_snapshot) | item id from `buildForOrg(job.orgId)` item list | **system** | Search index worker. Reads the cluster snapshot bounds; reads no table. |
| 28f | `data-layer/search-index.service.ts:343` | prisma | `waitForRunningWriters` | none (pg_current_snapshot) | item id from `buildForOrg(job.orgId)` item list | **system** | As row 28e. |
| 29 | `data-layer/search-index.service.ts:355` | prisma | `dropLegacyIndexes` | pg_indexes (catalog); the drops go through gg_drop_observation_index (row 298) | item id from `buildForOrg(job.orgId)` item list | **system** | Search index worker. Finds the old per-layer partial indexes of one layer to drop once its fill is ready. |
| 30 | `data-layer/search-index.service.ts:497` | prisma | `dropOrphanIndexes` | pg_indexes (catalog); the drops go through gg_drop_observation_index (row 298) | none | **system** | Search index worker, install-wide orphan cleanup. Runs inside runAsSystem, because the build itself runs as one org and the sweep must see every org. |
| 30a | `data-layer/search-index.service.ts:474` | prisma | `dropOrphanIndexes` | feature_search_field | none | **system** | Same sweep: lists the layers that have registered fields, to find the ones that no longer exist. |
| 30b | `data-layer/search-index.service.ts:497` | prisma | `dropOrphanIndexes` | feature_search_field (DELETE) | scope of a layer that no longer exists on any item | **system** | Same sweep: unregisters a deleted layer. |
| 30c | `data-layer/search-index.service.ts:498` | prisma | `dropOrphanIndexes` | feature_search (DELETE) | scope of a layer that no longer exists on any item | **system** | Same sweep: clears its stored values. |
| 30d | `data-layer/search-index.service.ts:0` | prisma | `dropIndexWithTimeout` | none (SET LOCAL lock_timeout) | none | **system** | Wraps each legacy index drop so it gives up after 5 s instead of queueing every write behind it.
| 32 | `data-layer/stamp-layer-source.ts:44` | prisma | `stampV3LayerSource` | item (FOR UPDATE) | `itemId` from caller | **item-scoped** | CH-IMP: IngestController import route (items.get + assertCanImportAllRows) and ImportJobsWorker (`job.itemId`, checked at enqueue). |
| 33 | `data-layer/tables.service.ts:90` | prisma | `aggregateBbox` | observation | scope `data_layer:<itemId>:<layerId>` | **item-scoped** | CH-IMP (ingest, import worker), plus housekeeping recompute and ItemBboxRefreshService (system callers). Result is stored on the same item, not returned. |
| 34 | `data-layer/tables.service.ts:148` | prisma | `lastDataActivityAt` | observation | scope from item id | **system** | Housekeeping stale-items report; items come from an org-filtered list. |
| 35 | `data-layer/tables.service.ts:215` | prisma | `stampFeatureCounts` | item (FOR UPDATE) | `itemId` from caller | **item-scoped** | CH-IMP (ingest, import worker); housekeeping recompute (system). |
| 35a | `data-layer/attachments.service.ts:412` | prisma | `keptKeys` | observation | scope `data_layer:<itemId>:<layerId>` plus the feature ids of the rows being deleted | **item-scoped** | Attachment remove and delete-all, item editors. Read only: finds storage keys still named in a feature's attributes so the object is kept. |
| 36 | `data-layer/tables.service.ts:259` | prisma | `readLiveCount` | observation | scope from `itemId` | **item-scoped** | Via stampFeatureCounts (above) and countLiveEntities (IngestController import route, CH-IMP). |
| 37 | `derived-layers/derived-layers.service.ts:435` | prisma | `enrichContext` | observation (through composed CTEs) | derived recipe source ids | **item-scoped** | Save path: ItemsService.enrichDerivedLayerData runs assertReadableDerivedLayerChain on the source and assertReadableDerivedLayerInput on every dependency before validateAndEnrich. |
| 38 | `derived-layers/derived-layers.service.ts:607` | prisma | `getGeoJson` | observation (through composed CTEs), item (boundary geometry) | recipe source ids; `boundaryClipId` from `?clip=` | item-scoped | Fixed in #800: the clip boundary is resolved through `resolveClipBoundaryGeometry` (caller can read it, or same organization as the layer) before this query runs. |
| 39 | `derived-layers/result-cache.ts:98` | prisma | `scopeVersions` | none (SET LOCAL, L98); observation (L101) | scopes parsed from the already composed derived SQL | **item-scoped** | Only called from DerivedLayersService.getGeoJson after its checks. Returns version hashes, not rows. |
| 40 | `derived-layers/result-cache.ts:101` | prisma | `scopeVersions` | none (SET LOCAL, L98); observation (L101) | scopes parsed from the already composed derived SQL | **item-scoped** | Only called from DerivedLayersService.getGeoJson after its checks. Returns version hashes, not rows. |
| 41 | `engine/copy-writer.ts:148` | pg | `begin` | none (BEGIN, SET LOCAL) | none | **item-scoped** | CopyWriter session setup. CopyWriter opens its own `pg.Pool` from DATABASE_URL, outside PrismaService. Used only by CH-IMP. |
| 42 | `engine/copy-writer.ts:157` | pg | `begin` | none (BEGIN, SET LOCAL) | none | **item-scoped** | CopyWriter session setup. CopyWriter opens its own `pg.Pool` from DATABASE_URL, outside PrismaService. Used only by CH-IMP. |
| 43 | `engine/copy-writer.ts:183` | pg | `deleteScope` | observation | scope from caller | **item-scoped** | CH-IMP replace mode. |
| 43a | `engine/copy-writer.ts:188` | pg | `deleteScope` | feature_search (DELETE) | scope from caller | **item-scoped** | CH-IMP replace mode, beside row 43 in the same transaction: the stored search values go with the rows. |
| 43b | `engine/copy-writer.ts:560` | pg | `dropDuplicateAppendCreates` | feature_search (DELETE, INSERT ... SELECT from observation) | scope from caller; entities returned by the dedupe delete just above | **item-scoped** | CH-IMP append, same transaction as row 43c. Re-derives the search values of features whose just-written row was dropped.
| 43c | `engine/copy-writer.ts:564` | pg | `dropDuplicateAppendCreates` | feature_search | as row 43b | **item-scoped** | As row 43b.
| 43d | `org-archive/archive-importer.ts:1566` | prisma | `rollback` | feature_search (DELETE) | scopes of the imported layers | **item-scoped** | Import rollback, beside the observation and feature_oid deletes.
| 44 | `engine/copy-writer.ts:188` | pg | `liveEntityIds` | observation | scope from caller | **item-scoped** | CH-IMP. Runs through the CopyWriter.query passthrough (L189). |
| 45 | `engine/copy-writer.ts:224` | pg | `query` | any (passthrough) | whatever the caller passes | **item-scoped** | Passthrough used by liveEntityIds and by DataLayerEngine.commitCopiedLayer (`writer.query`). Callers are CH-IMP only. |
| 46 | `engine/copy-writer.ts:252` | pg | `beginCopy` | observation (COPY FROM) | scope column written by the encoder from caller args | **item-scoped** | CH-IMP. |
| 47 | `engine/copy-writer.ts:458` | pg | `dropDuplicateAppendCreates` | item (FOR UPDATE), advisory locks, observation | `itemId` and scope from caller | **item-scoped** | CH-IMP append mode. |
| 48 | `engine/copy-writer.ts:479` | pg | `dropDuplicateAppendCreates` | item (FOR UPDATE), advisory locks, observation | `itemId` and scope from caller | **item-scoped** | CH-IMP append mode. |
| 49 | `engine/copy-writer.ts:495` | pg | `dropDuplicateAppendCreates` | item (FOR UPDATE), advisory locks, observation | `itemId` and scope from caller | **item-scoped** | CH-IMP append mode. |
| 50 | `engine/copy-writer.ts:535` | pg | `commit` | none (COMMIT) | none | **item-scoped** | CH-IMP. |
| 50a | `import-jobs/import-jobs.worker.ts:458` | pg | `runJob` | observation | scope from the job (item and layer the caller may edit) | **item-scoped** | Finds ids used by more than one row of the file, in the copy transaction, before commit. |
| 50b | `import-jobs/import-jobs.worker.ts:642` | pg | `assertUneditedSinceCopy` | item | job item id | **item-scoped** | Reads the layer's syncVersion, attachment edit count and copy point for a replace that must not overwrite edits. |
| 50c | `import-jobs/import-jobs.worker.ts:678` | pg | `assertUneditedSinceCopy` | observation | scope from the job | **item-scoped** | Counts, dates and authors of edits since the last copy, to put in the refusal message. |
| 50d | `import-jobs/import-jobs.worker.ts:687` | pg | `assertUneditedSinceCopy` | user | author ids read from this layer's observations | **item-scoped** | Turns author ids into usernames for that message. |
| 50e | `data-layer/attachments.service.ts:609` | prisma | `attachmentEditCount` | item (the layer's `attachmentEdits` in data_json) | item and layer of an attachment the caller was just allowed to add or remove | **item-scoped** | Adds one to the layer's count of attachment changes, in the same transaction as the file row added or removed (or alone, before a delete-all), so the edit guard of a replace import sees it. All values bound. |
| 50j | `data-layer/attachments.service.ts:698` | prisma | `featuresWithoutRow` | feature_attachment, observation | item and layer of a move the caller was allowed to run (all rows of the layer), scope from `scope(itemId, layerId)` | **item-scoped** | Read only: feature ids that have files and no live feature row now (latest version of the feature is a delete or there is none). Feeds the move clean-up plan. All values bound. |
| 50k | `data-layer/attachments.service.ts:689` | prisma | `databaseNow` | none (the clock) | nothing: no caller value is used | **system** | Reads the database clock, rounded up to the millisecond, for the cut-off of a move clean-up's pages. Nothing is read from a table and no value is bound. |
| 50l | `data-layer/attachments.service.ts:678` | prisma | `lockItemForMove` | item (`FOR NO KEY UPDATE`) | item id of a move the caller was allowed to run | **item-scoped** | Locks the item row against the move's own steps and reads its data, so the state and run id are checked again right before a clean-up removes files. `NO KEY UPDATE` so the attachment rows' foreign key checks do not wait on it. Value bound. |
| 50m | `data-layer/move-repeat-db.ts:20` | prisma | `endFlags` (change feed read, share, access change) | item (`jsonb_path_exists`) | item and layer ids of the change feed route, after its read access check | **item-scoped** | Asks whether the layer's repeat flag is still on, so the change feed route can end it for good. Read only, ids bound; the write that follows takes the item row lock. |
| 50n | `engine/data-layer.ts:1539` | pg | `commitCopiedLayer` | item, item_share (read only) | item id of the replace import | **item-scoped** | Hands the CopyWriter connection to the exposure check, so a repeat copy re-reads whether the layer is shared or used by another item under the item lock. Statements live in `move-repeat.ts`, values bound. |
| 50o | `engine/data-layer.ts:1540` | pg | `commitCopiedLayer` | item (read only) | item id of the replace import | **item-scoped** | The same connection for the related layers check: edits to child layers since their own copy, under the item lock. |
| 50p | `import-jobs/import-jobs.worker.ts:656` | pg | `assertUneditedSinceCopy` | item, item_share (read only) | job item id | **item-scoped** | The same exposure check, before a repeat copy starts. |
| 50r | `data-layer/move-repeat-db.ts:113` | prisma | `endRepeatForMentions` | item (read only) | ids found in the data being saved, bound, and the caller's org | **org-scoped** | Finds the organization's layers that an item being created or saved names and whose repeat flag is still on, so the flag can be ended before the item is written. Read only; the write that follows takes the item row lock. |
| 50s | `data-layer/move-repeat-db.ts:136` | prisma | `endRepeatForMentionsIn` | item (read only) | ids found in the data of an item being imported, bound, and the importing org | **org-scoped** | The archive import's own transaction: finds the organization's layers that an imported item names and whose repeat flag is still on, then locks and ends each one in that transaction. |
| 50q | `import-jobs/import-jobs.worker.ts:657` | pg | `assertUneditedSinceCopy` | item (read only) | job item id | **item-scoped** | The same related layers check, before a repeat copy starts. |
| 50f | `engine/data-layer.ts:1570` | pg | `commitCopiedLayer` | item (FOR UPDATE) | item id of the replace import | **item-scoped** | Locks the item when a replace changed nothing, so its copy point can still be recorded. |
| 50g | `engine/data-layer.ts:1580` | pg | `commitCopiedLayer` | item | item id of the replace import | **item-scoped** | Writes the copy point on the layer in the import's own transaction. |
| 50h | `import-jobs/import-jobs.worker.ts:664` | pg | `assertUneditedSinceCopy` | feature_attachment | item and layer of the job being copied | **item-scoped** | Counts a layer's files when it was copied before attachment changes were counted, so the guard says it cannot tell. |
| 50t | `import-jobs/import-jobs.worker.ts:589` | pg | `runJob` | import_job (FOR UPDATE) | id of the job this worker is running | **system** | The last look at a cancel request, under the job row lock in the copy's own transaction, just before commit. |
| 50u | `import-jobs/import-jobs.worker.ts:612` | pg | `runJob` | import_job | id of the job this worker is running | **system** | Records that the copy can no longer be rolled back, with what the steps after the commit need, in the same transaction, so a later cancel changes nothing and a dead worker can be finished. |
| 50i | `engine/data-layer.ts:3837` | prisma | `readHashPage` | observation | scope `data_layer:<itemId>:<layerId>` from the route's item and layer, field names bound as an array | **item-scoped** | `GET items/:id/layers/:layerId/row-hashes`, after `assertV3Layer` read access, refused when the caller has an area or own-rows limit. Read only: latest live version per entity (a page stops after 32 MB of shapes), the named fields' jsonb type and text, and the shape as plain well known binary, for the row hash of a move to GratisGIS. All values bound. |
| 51 | `engine/data-layer.ts:77` | raw | `expressionSqlFragment` | n/a (fragment) | n/a | **item-scoped** | `Prisma.raw` over SQL text from the expression compiler; values stay in params. Used by ExpressionsService.tileComputed for CH-V3R tiles. Compiler output is trusted, not re-audited here. |
| 52 | `engine/data-layer.ts:679` | prisma | `compileViaFilter` | observation (parent layer keys) | parent item and layer from `?via=` | **item-scoped** | CH-VIA. L699 and L702 are `Prisma.raw` of a constant CTE name. |
| 53 | `engine/data-layer.ts:715` | raw | `compileViaFilter` | observation (parent layer keys) | parent item and layer from `?via=` | **item-scoped** | CH-VIA. L699 and L702 are `Prisma.raw` of a constant CTE name. |
| 54 | `engine/data-layer.ts:712` | raw | `compileViaFilter` | observation (parent layer keys) | parent item and layer from `?via=` | **item-scoped** | CH-VIA. L699 and L702 are `Prisma.raw` of a constant CTE name. |
| 55 | `engine/data-layer.ts:774` | raw | `compileAttrGroup` | n/a (fragment) | n/a | **item-scoped** | `Prisma.raw` of fixed column aliases (`attrs`, `p.attrs`, `entity`, `p.entity`). No input reaches it. |
| 56 | `engine/data-layer.ts:774` | raw | `compileAttrGroup` | n/a (fragment) | n/a | **item-scoped** | `Prisma.raw` of fixed column aliases (`attrs`, `p.attrs`, `entity`, `p.entity`). No input reaches it. |
| 57 | `engine/data-layer.ts:852` | raw | `compileAttrGroup` | n/a (fragment) | n/a | **item-scoped** | `Prisma.raw` of fixed column aliases (`attrs`, `p.attrs`, `entity`, `p.entity`). No input reaches it. |
| 58 | `engine/data-layer.ts:852` | raw | `compileAttrGroup` | n/a (fragment) | n/a | **item-scoped** | `Prisma.raw` of fixed column aliases (`attrs`, `p.attrs`, `entity`, `p.entity`). No input reaches it. |
| 59 | `engine/data-layer.ts:1240` | prisma | `scopeDataVersion` | none (SET LOCAL, L1181); observation (L1184) | scope from caller | **item-scoped** | Cache version probe for CH-V3R, CH-PUB and CH-OGC reads. Returns a hash. |
| 60 | `engine/data-layer.ts:1237` | prisma | `scopeDataVersion` | none (SET LOCAL, L1181); observation (L1184) | scope from caller | **item-scoped** | Cache version probe for CH-V3R, CH-PUB and CH-OGC reads. Returns a hash. |
| 61a | `engine/data-layer.ts:1281` | prisma | `commitLayerSync` | none (SET LOCAL statement_timeout) | integer `Math.floor(opts.timeoutMs)`, a server constant from the bulk edit engine, never user input | **item-scoped** | Raises the per-transaction timeout for chunked assistant bulk edits. Caller is AssistantEditService after its all-rows write access check. |
| 61b | `assistant-edit/assistant-edit.service.ts:819` | prisma | `lockedInstant` | item (SELECT id FOR UPDATE) | `itemId` from the plan input and the org from the resolved access | **item-scoped** | Takes the plan instant under the item lock so every earlier write has committed. Filters on org_id as well. Caller is AssistantEditService.plan after its all-rows write access check. |
| 61 | `engine/data-layer.ts:1281` | prisma | `commitLayerSync` | item (FOR UPDATE, L1218; UPDATE, L1248) | `itemId` from caller | **item-scoped** | DataLayerFeaturesService write paths: insertFeatures, updateFeature, deleteFeature, calculateField. Callers CH-V3W, CH-FORM, CH-NEW. |
| 62 | `engine/data-layer.ts:1313` | prisma | `commitLayerSync` | item (FOR UPDATE, L1218; UPDATE, L1248) | `itemId` from caller | **item-scoped** | DataLayerFeaturesService write paths: insertFeatures, updateFeature, deleteFeature, calculateField. Callers CH-V3W, CH-FORM, CH-NEW. |
| 63 | `engine/data-layer.ts:1342` | prisma | `commitLayersSync` | item (FOR UPDATE) | `itemId` from FeatureServerAccessService | **item-scoped** | As rows 61 and 62, for several sublayers in one transaction. Callers checked edit rights first (access.layer(..., 'edit'): ItemsService.assertCanEdit, assertLayerEditingEnabled, featureScopeFor edit). |
| 64 | `engine/data-layer.ts:1373` | prisma | `commitLayersSync` | item (UPDATE data_json) | as row 145 | **item-scoped** | As row 145. |
| 65 | `engine/data-layer.ts:1420` | pg | `commitCopiedLayer` | item, observation | `itemId`, `layerId` from caller | **item-scoped** | CH-IMP (IngestController import route, ImportJobsWorker). All statements on the CopyWriter connection. |
| 66 | `engine/data-layer.ts:1431` | pg | `commitCopiedLayer` | item, observation | `itemId`, `layerId` from caller | **item-scoped** | CH-IMP (IngestController import route, ImportJobsWorker). All statements on the CopyWriter connection. |
| 67 | `engine/data-layer.ts:1449` | pg | `commitCopiedLayer` | item, observation | `itemId`, `layerId` from caller | **item-scoped** | CH-IMP (IngestController import route, ImportJobsWorker). All statements on the CopyWriter connection. |
| 68 | `engine/data-layer.ts:1467` | pg | `commitCopiedLayer` | item, observation | `itemId`, `layerId` from caller | **item-scoped** | CH-IMP (IngestController import route, ImportJobsWorker). All statements on the CopyWriter connection. |
| 69 | `engine/data-layer.ts:1477` | pg | `commitCopiedLayer` | item, observation | `itemId`, `layerId` from caller | **item-scoped** | CH-IMP (IngestController import route, ImportJobsWorker). All statements on the CopyWriter connection. |
| 70 | `engine/data-layer.ts:1497` | pg | `commitCopiedLayer` | item, observation | `itemId`, `layerId` from caller | **item-scoped** | CH-IMP (IngestController import route, ImportJobsWorker). All statements on the CopyWriter connection. |
| 71 | `engine/data-layer.ts:1528` | pg | `commitCopiedLayer` | item, observation | `itemId`, `layerId` from caller | **item-scoped** | CH-IMP (IngestController import route, ImportJobsWorker). All statements on the CopyWriter connection. |
| 72 | `engine/data-layer.ts:1547` | pg | `commitCopiedLayer` | item, observation | `itemId`, `layerId` from caller | **item-scoped** | CH-IMP (IngestController import route, ImportJobsWorker). All statements on the CopyWriter connection. |
| 73 | `engine/data-layer.ts:1776` | prisma | `writeFeaturesCreateIdempotent` | none (advisory lock, L1640); observation (L1646) | scope from `itemId`, `layerId` | **item-scoped** | DataLayerFeaturesService.insertFeatures. CH-V3W, CH-FORM, CH-NEW. |
| 74 | `engine/data-layer.ts:1782` | prisma | `writeFeaturesCreateIdempotent` | none (advisory lock, L1640); observation (L1646) | scope from `itemId`, `layerId` | **item-scoped** | DataLayerFeaturesService.insertFeatures. CH-V3W, CH-FORM, CH-NEW. |
| 75 | `engine/data-layer.ts:2032` | prisma | `insertUpdatesIfHead` | observation | scope from caller, entity ids from request | **item-scoped** | DataLayerFeaturesService.updateFeature / calculateField. CH-V3W. Entity ids are only matched inside the checked scope. |
| 76 | `engine/data-layer.ts:2038` | prisma | `insertUpdatesIfHead` | observation | scope from caller, entity ids from request | **item-scoped** | DataLayerFeaturesService.updateFeature / calculateField. CH-V3W. Entity ids are only matched inside the checked scope. |
| 77 | `engine/data-layer.ts:2080` | prisma | `insertUpdatesIfHead` | observation | scope from caller, entity ids from request | **item-scoped** | DataLayerFeaturesService.updateFeature / calculateField. CH-V3W. Entity ids are only matched inside the checked scope. |
| 78 | `engine/data-layer.ts:2208` | prisma | `listDeltaSince` | observation | scope from caller | **item-scoped** | DataLayerFeaturesService.listDelta. CH-V3R (`delta` route). |
| 79 | `engine/data-layer.ts:2283` | prisma | `listDeltaSince` | observation | scope from caller | **item-scoped** | DataLayerFeaturesService.listDelta. CH-V3R (`delta` route). |
| 80 | `engine/data-layer.ts:2462` | prisma | `listFeatures` | observation | scope from caller | **item-scoped** | CH-V3R, CH-PUB, CH-OGC, CH-SVC, CH-SAMPLES, and re-reads inside CH-V3W write paths. |
| 81 | `engine/data-layer.ts:2573` | prisma | `listFeatures` | observation | scope from caller | **item-scoped** | CH-V3R, CH-PUB, CH-OGC, CH-SVC, CH-SAMPLES, and re-reads inside CH-V3W write paths. |
| 82 | `engine/data-layer.ts:2963` | prisma | `readFeaturePage` | observation | scope from caller | **item-scoped** | CH-V3R (`features?limit=`), CH-PUB, CH-OGC. |
| 83 | `engine/data-layer.ts:3039` | prisma | `readFeaturePage` | observation | scope from caller | **item-scoped** | CH-V3R (`features?limit=`), CH-PUB, CH-OGC. |
| 84 | `engine/data-layer.ts:3377` | raw | `pageFeatures` | observation | scope from caller | **item-scoped** | CH-V3R (`features-page`), CH-PUB. L3213 and L3215 are `Prisma.raw` of `ASC`/`DESC` and a fixed alias. |
| 85 | `engine/data-layer.ts:3379` | raw | `pageFeatures` | observation | scope from caller | **item-scoped** | CH-V3R (`features-page`), CH-PUB. L3213 and L3215 are `Prisma.raw` of `ASC`/`DESC` and a fixed alias. |
| 86 | `engine/data-layer.ts:3415` | prisma | `pageFeatures` | observation | scope from caller | **item-scoped** | CH-V3R (`features-page`), CH-PUB. L3213 and L3215 are `Prisma.raw` of `ASC`/`DESC` and a fixed alias. |
| 87 | `engine/data-layer.ts:3438` | prisma | `pageFeatures` | observation | scope from caller | **item-scoped** | CH-V3R (`features-page`), CH-PUB. L3213 and L3215 are `Prisma.raw` of `ASC`/`DESC` and a fixed alias. |
| 88 | `engine/data-layer.ts:3480` | prisma | `pageFeatures` | observation | scope from caller | **item-scoped** | CH-V3R (`features-page`), CH-PUB. L3213 and L3215 are `Prisma.raw` of `ASC`/`DESC` and a fixed alias. |
| 88a | `engine/data-layer.ts:3513` | prisma | `pageFeatures` | observation | scope from caller | **item-scoped** | Second statement of a page read: the geometry of the page's entities, with the same geo limit and boundary clip applied again. CH-V3R (`features-page`), CH-PUB. L3495 to L3497 are fixed `Prisma.sql` fragments. |
| 88a | `engine/data-layer.ts:3499` | prisma | `pageFeatures` | observation | scope from caller | **item-scoped** | CH-V3R (`features-page`, `geometry=`). Reads the geometry of the page's kept entity ids only; the ids come from the scoped query above, and `geometry` is a fixed choice of three SQL fragments. |
| 89 | `engine/data-layer.ts:3850` | raw | `aggregateFeaturesUncached` | observation | scope from caller | **item-scoped** | CH-V3R (`aggregate`), CH-PUB. The `Prisma.raw` sites are generated aliases (`g0`, `a0`, bin alias); field names go in as params. |
| 90 | `engine/data-layer.ts:3852` | raw | `aggregateFeaturesUncached` | observation | scope from caller | **item-scoped** | CH-V3R (`aggregate`), CH-PUB. The `Prisma.raw` sites are generated aliases (`g0`, `a0`, bin alias); field names go in as params. |
| 91 | `engine/data-layer.ts:3873` | raw | `aggregateFeaturesUncached` | observation | scope from caller | **item-scoped** | CH-V3R (`aggregate`), CH-PUB. The `Prisma.raw` sites are generated aliases (`g0`, `a0`, bin alias); field names go in as params. |
| 92 | `engine/data-layer.ts:3875` | raw | `aggregateFeaturesUncached` | observation | scope from caller | **item-scoped** | CH-V3R (`aggregate`), CH-PUB. The `Prisma.raw` sites are generated aliases (`g0`, `a0`, bin alias); field names go in as params. |
| 93 | `engine/data-layer.ts:3919` | raw | `aggregateFeaturesUncached` | observation | scope from caller | **item-scoped** | CH-V3R (`aggregate`), CH-PUB. The `Prisma.raw` sites are generated aliases (`g0`, `a0`, bin alias); field names go in as params. |
| 94 | `engine/data-layer.ts:4041` | raw | `aggregateFeaturesUncached` | observation | scope from caller | **item-scoped** | CH-V3R (`aggregate`), CH-PUB. The `Prisma.raw` sites are generated aliases (`g0`, `a0`, bin alias); field names go in as params. |
| 95a | `engine/data-layer.ts:3677` | prisma | `currentTableOrg` | feature_current_scope (registry, row-level policy by org) | scope from caller; reads only the layer's own registry row, no data | **item-scoped** | CH-V3R (`aggregate`), CH-PUB. Says whether the current-features table may answer this read; no row is returned to the caller. |
| 95 | `engine/data-layer.ts:4124` | prisma | `aggregateFeaturesUncached` | observation; area_of_interest by `area` id | scope from caller; area id checked by AreaOfInterestService.touch | **item-scoped** | CH-V3R (`aggregate`), CH-PUB. The `Prisma.raw` sites are generated aliases (`g0`, `a0`, bin alias); field names go in as params. |
| 96 | `engine/data-layer.ts:4389` | prisma | `searchFeatures` | observation | scope from caller | **item-scoped** | CH-V3R (`features-search`), CH-PUB, CH-SVC (AiFeaturesService). |
| 97 | `engine/data-layer.ts:4418` | prisma | `selectionExtent` | observation | scope from caller | **item-scoped** | CH-V3R (`selection-extent`). |
| 98 | `engine/data-layer.ts:4551` | prisma | `filteredExtent` | observation | scope from caller | **item-scoped** | CH-V3R (`filtered-extent`), CH-PUB. |
| 99 | `engine/data-layer.ts:5033` | raw | `computeMvtTileBytes` | observation | scope from caller | **item-scoped** | CH-V3R (`tile`), CH-PUB, public OGC tiles. L4658: field names pass `SAFE_NAME`; L4667: names pass `^expr\.[A-Za-z_]...`. |
| 100 | `engine/data-layer.ts:5042` | raw | `computeMvtTileBytes` | observation | scope from caller | **item-scoped** | CH-V3R (`tile`), CH-PUB, public OGC tiles. L4658: field names pass `SAFE_NAME`; L4667: names pass `^expr\.[A-Za-z_]...`. |
| 101 | `engine/data-layer.ts:5258` | prisma | `computeMvtTileBytes` | observation | scope from caller | **item-scoped** | CH-V3R (`tile`), CH-PUB, public OGC tiles. L4658: field names pass `SAFE_NAME`; L4667: names pass `^expr\.[A-Za-z_]...`. |
| 102 | `engine/engine.service.ts:125` | prisma | `writeIfHead` | none (advisory locks, L125); observation (L126) | scope on the observation built by DataLayerEngine | **item-scoped** | DataLayerEngine.writeFeatureUpdate. CH-V3W. |
| 103 | `engine/engine.service.ts:126` | prisma | `writeIfHead` | none (advisory locks, L125); observation (L126) | scope on the observation built by DataLayerEngine | **item-scoped** | DataLayerEngine.writeFeatureUpdate. CH-V3W. |
| 104 | `engine/engine.service.ts:167` | prisma | `insertOne` | observation | scope on the observation | **item-scoped** | DataLayerEngine writes (CH-V3W, CH-FORM, CH-NEW). |
| 105 | `engine/engine.service.ts:253` | prisma | `writeMany` | observation | scope on the observations | **item-scoped** | DataLayerEngine writes (CH-V3W, CH-FORM, CH-NEW) and OsmService cache writes (`osm:<hash>` scope, shared public cache). |
| 106 | `engine/tile-cache.service.ts:1069` | pg | `ensureListener` | none (LISTEN) | none | **system** | Own `pg.Client`, held for the process lifetime. Must not be stamped per request (RB-06 trap). |
| 107 | `expressions/expressions.service.ts:338` | prisma | `runBounded` | none (SET LOCAL, L338); observation (L339) | item and referenced layers | **item-scoped** | evaluate / valuesForFeatures: `prepare()` runs sourceAccessFor on the item and prepareExpressionData checks `canRead` (or `access = public` for anonymous) on every referenced layer, same org for name lookups. Callers pass an item already checked by assertV3Layer or the public gate. |
| 108 | `expressions/expressions.service.ts:339` | prisma | `runBounded` | none (SET LOCAL, L338); observation (L339) | item and referenced layers | **item-scoped** | evaluate / valuesForFeatures: `prepare()` runs sourceAccessFor on the item and prepareExpressionData checks `canRead` (or `access = public` for anonymous) on every referenced layer, same org for name lookups. Callers pass an item already checked by assertV3Layer or the public gate. |
| 109 | `features/features.service.ts:198` | prisma | `provisionTable` | fs_<id> (DDL) | `itemId` via `toTableName` (UUID regex) | **item-scoped** | CH-LEG: FeaturesController.requireEditAccessAndProvision (items.get + canEdit), IngestController POST /items/:id/ingest (items.get + canEdit). |
| 110 | `features/features.service.ts:213` | prisma | `provisionTable` | fs_<id> (DDL) | `itemId` via `toTableName` (UUID regex) | **item-scoped** | CH-LEG: FeaturesController.requireEditAccessAndProvision (items.get + canEdit), IngestController POST /items/:id/ingest (items.get + canEdit). |
| 111 | `features/features.service.ts:219` | prisma | `provisionTable` | fs_<id> (DDL) | `itemId` via `toTableName` (UUID regex) | **item-scoped** | CH-LEG: FeaturesController.requireEditAccessAndProvision (items.get + canEdit), IngestController POST /items/:id/ingest (items.get + canEdit). |
| 112 | `features/features.service.ts:224` | prisma | `provisionTable` | fs_<id> (DDL) | `itemId` via `toTableName` (UUID regex) | **item-scoped** | CH-LEG: FeaturesController.requireEditAccessAndProvision (items.get + canEdit), IngestController POST /items/:id/ingest (items.get + canEdit). |
| 113 | `features/features.service.ts:233` | prisma | `provisionTable` | fs_<id> (DDL) | `itemId` via `toTableName` (UUID regex) | **item-scoped** | CH-LEG: FeaturesController.requireEditAccessAndProvision (items.get + canEdit), IngestController POST /items/:id/ingest (items.get + canEdit). |
| 114 | `features/features.service.ts:246` | prisma | `dropTable` | fs_<id> (DROP) | `itemId` | **item-scoped** | No caller in the tree (dead code). Teardown uses ItemsService.tearDownItemBackingStorage instead. |
| 115 | `features/features.service.ts:253` | prisma | `tableExists` | information_schema.tables | `itemId` | **item-scoped** | CH-LEG requireReadAccess; RelationshipsController create after requireAdmin + canAdmin on the child. |
| 116 | `features/features.service.ts:357` | prisma | `bulkInsertCore` | fs_<id> | `itemId` | **item-scoped** | CH-LEG append and import (requireEditAccess / requireEditAccessAndProvision). |
| 117 | `features/features.service.ts:384` | prisma | `replaceAll` | fs_<id> | `itemId` | **item-scoped** | CH-LEG bulk import; IngestController POST /items/:id/ingest. |
| 118 | `features/features.service.ts:449` | prisma | `updateFeature` | fs_<id> | `itemId`, feature id from route | **item-scoped** | CH-LEG PATCH (requireEditAccess + scopeFor edit). |
| 119 | `features/features.service.ts:462` | prisma | `updateFeature` | fs_<id> | `itemId`, feature id from route | **item-scoped** | CH-LEG PATCH (requireEditAccess + scopeFor edit). |
| 120 | `features/features.service.ts:485` | prisma | `updateFeature` | fs_<id> | `itemId`, feature id from route | **item-scoped** | CH-LEG PATCH (requireEditAccess + scopeFor edit). |
| 121 | `features/features.service.ts:540` | prisma | `deleteFeature` | fs_<id> | `itemId`, feature id from route | **item-scoped** | CH-LEG DELETE (requireEditAccess + scopeFor edit). |
| 122 | `features/features.service.ts:606` | prisma | `query` | fs_<id> | `itemId` | **item-scoped** | CH-LEG GET list (requireReadAccess + scopeFor read). |
| 123 | `features/features.service.ts:651` | prisma | `getFeature` | fs_<id> | `itemId`, feature id | **item-scoped** | CH-LEG GET one, related routes (parent requireReadAccess). |
| 124 | `features/features.service.ts:687` | prisma | `getHistory` | fs_<id> | `itemId`, feature id | **item-scoped** | CH-LEG history (requireReadAccess). |
| 125 | `features/features.service.ts:703` | prisma | `stats` | fs_<id> | `itemId` | **item-scoped** | FeaturesController.syncItemMeta after a checked write; IngestController after canEdit. |
| 126 | `features/features.service.ts:754` | prisma | `addParentKeyColumn` | fs_<child id> (ALTER, CREATE INDEX) | `dto.relatedItemId` | **item-scoped** | RelationshipsController.create: requireAdmin on the parent and `canAdmin` on the child. |
| 127 | `features/features.service.ts:757` | prisma | `addParentKeyColumn` | fs_<child id> (ALTER, CREATE INDEX) | `dto.relatedItemId` | **item-scoped** | RelationshipsController.create: requireAdmin on the parent and `canAdmin` on the child. |
| 128 | `features/features.service.ts:804` | prisma | `getRelatedFeatures` | fs_<child id> | `childItemId` from route | **item-scoped** | FeaturesController.listRelated: requireReadAccess on parent and child, scopeFor on both. |
| 129 | `features/features.service.ts:840` | prisma | `createRelatedFeature` | fs_<child id> | `childItemId` from route | **item-scoped** | FeaturesController.createRelated: requireReadAccess on parent, requireEditAccess on child. |
| 130 | `features/features.service.ts:888` | prisma | `assertGeometriesInsideLimit` | none (PostGIS on bound values) | none | **system** | Pure computation. Reads no table. |
| 131 | `featureserver/feature-oid.service.ts:156` | prisma | `backfill` | none (SET LOCAL statement_timeout) | none | **system** | Lifts the timeout for one ObjectID backfill transaction. |
| 132 | `featureserver/feature-oid.service.ts:159` | prisma | `backfill` | none (pg_advisory_xact_lock) | scope as row 131, bound as a parameter | **system** | Lets one replica at a time backfill a scope. Takes a lock and reads no table. |
| 133 | `featureserver/feature-oid.service.ts:162` | prisma | `backfill` | feature_oid (INSERT ... SELECT from observation) | scope from an item the cron listed, or from a FeatureServer route that already checked the caller can read the layer | **item-scoped** | Writes only ObjectID numbers for one scope; returns nothing. Leader cron (system) or the FeatureServer routes (PR 2+), which check layer access first. |
| 134 | `featureserver/feature-oid.ts:28` | prisma | `forgetItemOids` | feature_oid (DELETE by scope prefix) | `itemId` of the item being purged | **item-scoped** | Called from tearDownItemBackingStorage, same checks as rows 184 to 156. |
| 134a | `data-layer/feature-search.ts:19` | prisma | `forgetItemSearch` | feature_search_field (DELETE by scope prefix) | `itemId` of the item being purged | **item-scoped** | Called from item teardown beside forgetItemOids, same transaction and checks as row 134. |
| 134b | `data-layer/feature-search.ts:20` | prisma | `forgetItemSearch` | feature_search (DELETE by scope prefix) | `itemId` of the item being purged | **item-scoped** | As row 134a. |
| 134c | `data-layer/feature-search.ts:19` | prisma | `forgetItemSearch` | feature_search_field (SELECT by scope prefix) | `itemId` of the item being purged | **item-scoped** | Finds the item's scopes in the small registry so the values are deleted by exact scope. As row 134a.
| 134d | `data-layer/feature-current.service.ts:48` | prisma | `reconcileScope` | feature_current_scope (via gg_feature_current_register, SELECT state), feature_current (via fill and verify functions) | scope from `registerMissing`, `nextUnfinished` or the caller | **system** | Worker pass. Every write goes through the owner-rights `gg_feature_current_*` functions, which refuse a layer the caller may not touch (gg_ddl_scope_allowed). Also reads `pg_snapshot_*` to wait for running writers. L52, L83, L99, L119, L131, L139, L150, L151, L163, L164 are the same family: register, fill, verify, promote-due and the unfinished-layer lookup, all by exact scope.|
| 134e | `data-layer/feature-current.service.ts:184` | prisma | `waitForRunningWriters` | none (transaction snapshot) | n/a | **system** | `pg_current_snapshot()` and `pg_snapshot_xmin/xmax` only, as the search fill. L191 is the loop probe.|
| 134f | `data-layer/feature-current.ts:18` | prisma | `forgetItemCurrent` | feature_current_scope (SELECT by scope prefix), feature_current (via gg_feature_current_forget) | `itemId` of the item being purged | **item-scoped** | Called in the purge transaction before the item's observation rows are deleted. L22 calls the owner-rights forget function per scope, which checks the caller may touch it.|
| 134g | `data-layer/feature-current.service.ts:128` | prisma | `nextUnfinished`, `noteAttempt`, `forgetStale`, `givenUp`, `reset` | feature_current_scope, item (SELECT); gg_feature_current_note_attempt, gg_feature_current_reset and gg_feature_current_forget (owner-rights) | scope from the registry | **system** | Worker pass only (`runAsSystem`). Reads which layers are unfinished or stale; every change goes through the owner-rights functions, which check the caller may touch the layer. The repair and verify calls are in `reconcileScope` (rows 134d).|
| 134h | `data-layer/feature-current.service.ts:135` | prisma | `nextToRecheck` | feature_current_scope, item (SELECT) | none from a caller; the worker's system context picks the finished layer with the oldest check | **system** | Worker only. Returns one scope name; the check itself goes through gg_feature_current_verify, which checks the layer. |
| 135 | `featureserver/feature-oid.ts:29` | prisma | `forgetItemOids` | feature_oid_scope (DELETE by scope prefix) | `itemId` of the item being purged | **item-scoped** | As row 133. |
| 136 | `featureserver/feature-oid.ts:30` | prisma | `forgetItemOids` | featureserver_layer (DELETE by item id) | `itemId` of the item being purged | **item-scoped** | As row 133. |
| 137 | `featureserver/featureserver-query.service.ts:65` | prisma | `checkSr` | spatial_ref_sys | SRID from the query | **system** | PostGIS catalog lookup; no tenant data. |
| 138 | `featureserver/featureserver-query.service.ts:164` | prisma | `features` | feature_oid, observation | scope from FeatureServerAccessService | **item-scoped** | FeatureServerAccessService.service (ItemsService.get for a signed-in caller, `access = public` for anonymous) then `.layer` (SharingService.featureScopeFor, or the public-tier boundary). Geo limit and own-rows clip applied in rowsSql. Where clause compiled by esri-sql.ts: field names checked against the layer schema and bound, values bound. |
| 139 | `featureserver/featureserver-query.service.ts:197` | prisma | `ids` | feature_oid, observation | as row 137 | **item-scoped** | As row 137. |
| 140 | `featureserver/featureserver-query.service.ts:204` | prisma | `count` | feature_oid, observation | as row 137 | **item-scoped** | As row 137. |
| 141 | `featureserver/featureserver-query.service.ts:212` | prisma | `extent` | feature_oid, observation | as row 137 | **item-scoped** | As row 137. |
| 142 | `featureserver/featureserver-query.service.ts:225` | prisma | `layerExtent` | observation | scope from FeatureServerAccessService | **item-scoped** | Same access check as row 137. Returns the extent of every version ever written, not features; not clipped, like the bbox already shown in item metadata. |
| 143 | `featureserver/featureserver-query.service.ts:235` | prisma | `project` | none (PostGIS on bound values) | none | **system** | Reprojects an extent. Reads no table. |
| 144 | `featureserver/featureserver-query.service.ts:251` | prisma | `toWgs84` | none (PostGIS on bound values) | none | **system** | Reprojects edit geometries to EPSG:4326. Reads no table. |
| 145 | `featureserver/featureserver-query.service.ts:272` | prisma | `outsideLimit` | none (PostGIS on bound values) | geo limit from SharingService.featureScopeFor | **system** | Same test as the feature routes' assertGeometriesInsideLimit, on applyEdits geometries. Reads no table. |
| 146 | `featureserver/featureserver-query.service.ts:288` | raw | `statistics` | none (column alias) | none | **system** | `Prisma.raw` of a fixed alias `g<n>`; no input. |
| 147 | `featureserver/featureserver-query.service.ts:289` | raw | `statistics` | none (column alias) | none | **system** | Fixed alias `s<n>`; no input. |
| 148 | `featureserver/featureserver-query.service.ts:293` | raw | `statistics` | none (column alias) | none | **system** | GROUP BY of the fixed `g<n>` aliases. |
| 149 | `featureserver/featureserver-query.service.ts:294` | raw | `statistics` | none (column alias) | none | **system** | ORDER BY of the fixed `g<n>` aliases. |
| 150 | `featureserver/featureserver-query.service.ts:296` | prisma | `statistics` | feature_oid, observation | as row 137 | **item-scoped** | As row 137. Statistic types and fields checked in esri-query-params.ts. |
| 151 | `featureserver/featureserver-query.service.ts:324` | raw | `distinct` | none (column alias) | none | **system** | Fixed alias `d<n>`; no input. |
| 152 | `featureserver/featureserver-query.service.ts:328` | prisma | `distinct` | feature_oid, observation | as row 137 | **item-scoped** | As row 137. |
| 153 | `featureserver/featureserver-query.service.ts:332` | raw | `distinct` | none (column alias) | none | **system** | ORDER BY of the fixed `d<n>` aliases. |
| 154 | `featureserver/featureserver-query.service.ts:333` | prisma | `distinct` | feature_oid, observation | as row 137 | **item-scoped** | As row 137. |
| 155 | `feedback/feedback.service.ts:122` | prisma | `submit` | none (advisory lock) | hash of the client IP | **system** | Anonymous feedback rate limit lock. Reads no table. |
| 156 | `forms/forms.service.ts:404` | prisma | `reconcileFormMirrors` | form_submission, item, observation | none (sweep); joins require `l.org_id = f.org_id` | **system** | Leader-only cron. Each repair then goes through assertMirrorTarget (CH-FORM). |
| 157 | `geocoding/geocoder-indexes.ts:46` | prisma | `dropGeocoderIndexes` | pg_indexes (catalog); the drops go through gg_drop_observation_index (row 298) | `itemId` prefix | **item-scoped** | ItemsService.tearDownItemBackingStorage: user purge (items.get + canAdmin) or TrashPurgeService (system). |
| 159 | `geocoding/geocoding.service.ts:343` | prisma | `search` | none (set_config, L342); observation (L343) | scope from `config.sourceLayerId` | **item-scoped** | GeocodingService.search: items.get(geocoder), items.get(source layer), featureScopeFor on the source; own-rows and geo limit applied in SQL. |
| 160 | `geocoding/geocoding.service.ts:344` | prisma | `search` | none (set_config, L342); observation (L343) | scope from `config.sourceLayerId` | **item-scoped** | GeocodingService.search: items.get(geocoder), items.get(source layer), featureScopeFor on the source; own-rows and geo limit applied in SQL. |
| 161 | `geocoding/geocoding.service.ts:571` | prisma | `rebuildIndexes` | pg_indexes, pg_index, pg_class (catalog); observation count | geocoder item id and source layer id | **item-scoped** | items.get(geocoder) + `orgRole === admin` + canAdmin, then items.get(source). Index names use the item hex; field names pass `^[a-zA-Z0-9_]+$`. |
| 162 | `geocoding/geocoding.service.ts:582` | prisma | `rebuildIndexes` | pg_indexes, pg_index, pg_class (catalog); observation count | geocoder item id and source layer id | **item-scoped** | items.get(geocoder) + `orgRole === admin` + canAdmin, then items.get(source). Index names use the item hex; field names pass `^[a-zA-Z0-9_]+$`. |
| 164 | `geocoding/geocoding.service.ts:606` | prisma | `rebuildIndexes` | pg_indexes, pg_index, pg_class (catalog); observation count | geocoder item id and source layer id | **item-scoped** | items.get(geocoder) + `orgRole === admin` + canAdmin, then items.get(source). Index names use the item hex; field names pass `^[a-zA-Z0-9_]+$`. |
| 166 | `geocoding/geocoding.service.ts:684` | prisma | `rebuildIndexes` | pg_indexes, pg_index, pg_class (catalog); DDL on observation; observation count | geocoder item id and source layer id | **item-scoped** | items.get(geocoder) + `orgRole === admin` + canAdmin, then items.get(source). Index names use the item hex; field names pass `^[a-zA-Z0-9_]+$`. |
| 167 | `geocoding/geocoding.service.ts:685` | prisma | `rebuildIndexes` | pg_indexes, pg_index, pg_class (catalog); DDL on observation; observation count | geocoder item id and source layer id | **item-scoped** | items.get(geocoder) + `orgRole === admin` + canAdmin, then items.get(source). Index names use the item hex; field names pass `^[a-zA-Z0-9_]+$`. |
| 169 | `geocoding/geocoding.service.ts:699` | prisma | `rebuildIndexes` | pg_indexes, pg_index, pg_class (catalog); observation count | geocoder item id and source layer id | **item-scoped** | items.get(geocoder) + `orgRole === admin` + canAdmin, then items.get(source). Index names use the item hex; field names pass `^[a-zA-Z0-9_]+$`. |
| 170 | `health.controller.ts:25` | prisma | `check` | none (SELECT 1) | none | **system** | Public health endpoint. |
| 171 | `import-jobs/import-jobs.service.ts:185` | prisma | `claimNext` | import_job | none (queue claim) | **system** | Import worker claim. The statement comes from `common/fair-queue.ts`: oldest first, or organizations taking turns when there are many. |
| 172 | `items/credential-rekey.ts:172` | pg | `rekeyCredentials` | item_credential, org_ai_provider, feed_refresh, system_setting, backup_config (SELECT stored ciphertext) | none; table and column names come from the constant `CREDENTIAL_SOURCES` | **system** | Operator CLI (`credential-rekey.main.ts`) on its own `pg.Client`. Reads every stored credential to re-encrypt it with the current key. No request input reaches it. |
| 173 | `items/credential-rekey.ts:196` | pg | `rekeyCredentials` | item_credential, org_ai_provider, feed_refresh, system_setting, backup_config (UPDATE ciphertext, iv) | primary key read by row 172, bound as a parameter | **system** | As row 172. Compare-and-set on the old ciphertext and IV, so a credential rewritten since the read is left alone. |
| 174 | `items/data-snapshot.service.ts:109` | prisma | `purge` | item_data_snapshot | none (sweep) | **system** | Retention cron. Groups by item id, returns ids to its own cap loop only. |
| 175 | `items/item-bbox-refresh.service.ts:296` | prisma | `writeBbox` | item | item id from a feature write or the reverse walk | **system** | Background bbox refresh. Seed id comes from DataLayerFeaturesService.noteFeatureWrite (a checked write). See F-2 for the reverse walk. |
| 176 | `items/item-bbox-refresh.service.ts:311` | prisma | `growStoredBbox` | item | seed item id from a checked feature write | **system** | Background bbox refresh. |
| 177 | `items/item-bbox-refresh.service.ts:548` | prisma | `findReferencingItems` | item | ids of edited layers | item-scoped | Fixed in #800: references are followed and extents are used only within the same organization, or for public items. |
| 178 | `items/item-data-lock.ts:36` | prisma | `lockItemRow` | item (FOR UPDATE) | `id` from caller | **item-scoped** | Callers: ItemsService.updateOnce (get + canEdit), FeaturesController.syncItemMeta (CH-LEG), RelationshipsController create/remove (canAdmin on parent; child id from the stored relationship, change only when the child back-reference matches), DrawingsService.mutateMapData (loadMapItem + canEdit or the anonymous drawing flag), ItemsService.spliceFromFolders (system), DerivedLayerCacheRefresh (system). Returns data to the caller code, not to the user. |
| 179 | `items/items.service.ts:1211` | prisma | `buildListWhere` | item, item_share | `user.orgId` | **org-scoped** | Spatial pre-filter for GET /items: `org_id = user.orgId OR access = public OR shared`; when the list is held to the caller's organization (`ownOrgListScope`), `org_id = user.orgId` only. Final visibility is the Prisma `visibleWhere(user)` clause the ids are ANDed into. |
| 180 | `items/items.service.ts:1357` | prisma | `queryListRows` | item | ids of rows already returned by the visible list query | **item-scoped** | Decorates list rows (sublayer count, storage type, template). Ids come from `item.findMany({ where: visibleWhere })`. |
| 181 | `items/items.service.ts:1394` | prisma | `queryListRows` | item | ids of rows already returned by the visible list query | **item-scoped** | Decorates list rows (sublayer count, storage type, template). Ids come from `item.findMany({ where: visibleWhere })`. |
| 182 | `items/items.service.ts:1448` | prisma | `queryListRows` | item | ids of rows already returned by the visible list query | **item-scoped** | Decorates list rows (sublayer count, storage type, template). Ids come from `item.findMany({ where: visibleWhere })`. |
| 183 | `items/items.service.ts:3974` | prisma | `notifyDataCollectionSchemaBreak` | field_queue_manifest | data_collection id that references the edited layer | **item-scoped** | Runs in ItemsService.update of a layer (get + canEdit). User ids found are filtered by schemaBreakRecipients (canRead on the deployment) before any notification. |
| 184 | `items/items.service.ts:4396` | prisma | `tearDownItemBackingStorage` | none (SET LOCAL, L3998); observation (L3999); fs_<id> DROP (L4012) | `itemId` of the item being purged | **item-scoped** | ItemsService.purge (get with includeTrashed + canAdmin) and TrashPurgeService.purgeExpired (system cron). Table name from a UUID-shaped id. |
| 185 | `items/items.service.ts:4399` | prisma | `tearDownItemBackingStorage` | none (SET LOCAL, L3998); observation (L3999); fs_<id> DROP (L4012) | `itemId` of the item being purged | **item-scoped** | ItemsService.purge (get with includeTrashed + canAdmin) and TrashPurgeService.purgeExpired (system cron). Table name from a UUID-shaped id. |
| 186 | `items/items.service.ts:4416` | prisma | `tearDownItemBackingStorage` | none (SET LOCAL, L3998); observation (L3999); fs_<id> DROP (L4012) | `itemId` of the item being purged | **item-scoped** | ItemsService.purge (get with includeTrashed + canAdmin) and TrashPurgeService.purgeExpired (system cron). Table name from a UUID-shaped id. |
| 187 | `items/items.service.ts:4591` | prisma | `spliceFromLandingFeatured` | organization | purged item id | **system** | Cross-org cleanup by item id after a purge. Runs in the user purge request. Needs `runAsSystem` under RB-06 or other orgs keep a dead id. |
| 188 | `items/items.service.ts:4605` | prisma | `spliceFromFolders` | item (folders) | purged item id | **system** | Cross-org cleanup like the row above. |
| 189 | `items/items.service.ts:4872` | prisma | `getGeoJson` | fs_<id>; item (boundary geometry, via Prisma) | `id` from route; `boundaryClipId` from `?clip=` | item-scoped | Fixed in #800: the clip boundary is resolved through `resolveClipBoundaryGeometry` (caller can read it, or same organization as the layer) before this query runs. |
| 190 | `items/items.service.ts:4946` | prisma | `getGeoJson` | none (PostGIS on bound values) | none | **system** | Pure computation (geo limit test per feature). Reads no table. |
| 191 | `items/last-usage-stamp.ts:62` | prisma | `stamp` | item (last_usage_at) | `itemId` | **item-scoped** | ItemsController GET /items/:id after ItemsService.get; ItemProxyController after its item check. Writes a timestamp only. |
| 192 | `maintenance/collation-refresh.ts:51` | pg | `refreshCollations` | pg_roles, pg_database (catalog); REINDEX DATABASE; ALTER DATABASE; postgis_extensions_upgrade() | none | **system** | Maintenance CLI (`collation-refresh.main.ts`) with its own admin `pg.Client`. Database names are quoted with quoteIdent. |
| 193 | `maintenance/collation-refresh.ts:59` | pg | `refreshCollations` | pg_roles, pg_database (catalog); REINDEX DATABASE; ALTER DATABASE; postgis_extensions_upgrade() | none | **system** | Maintenance CLI (`collation-refresh.main.ts`) with its own admin `pg.Client`. Database names are quoted with quoteIdent. |
| 194 | `maintenance/collation-refresh.ts:80` | pg | `refreshCollations` | pg_roles, pg_database (catalog); REINDEX DATABASE; ALTER DATABASE; postgis_extensions_upgrade() | none | **system** | Maintenance CLI (`collation-refresh.main.ts`) with its own admin `pg.Client`. Database names are quoted with quoteIdent. |
| 195 | `maintenance/collation-refresh.ts:81` | pg | `refreshCollations` | pg_roles, pg_database (catalog); REINDEX DATABASE; ALTER DATABASE; postgis_extensions_upgrade() | none | **system** | Maintenance CLI (`collation-refresh.main.ts`) with its own admin `pg.Client`. Database names are quoted with quoteIdent. |
| 196 | `maintenance/collation-refresh.ts:85` | pg | `refreshCollations` | pg_roles, pg_database (catalog); REINDEX DATABASE; ALTER DATABASE; postgis_extensions_upgrade() | none | **system** | Maintenance CLI (`collation-refresh.main.ts`) with its own admin `pg.Client`. Database names are quoted with quoteIdent. |
| 197 | `maintenance/collation-refresh.ts:93` | pg | `refreshCollations` | pg_roles, pg_database (catalog); REINDEX DATABASE; ALTER DATABASE; postgis_extensions_upgrade() | none | **system** | Maintenance CLI (`collation-refresh.main.ts`) with its own admin `pg.Client`. Database names are quoted with quoteIdent. |
| 198 | `maintenance/feature-audit.service.ts:169` | prisma | `readWindow` | observation (read), item, user, item_share, group_member | none (a time window on `tx_time`) | **system** | Nightly feature audit. Reads feature rows written since the last run across every org, so it runs as system work on the leader only (`@RunAsSystem`, multi mode only). Returns layer scope, author and the org of each side. Writes nothing here; the flags are written through AdminAuditService, one per org. |
| 199 | `maintenance/partition-maintenance.service.ts:64` | prisma | `run` | partman.part_config and the partition sets it lists (CALL partman.run_maintenance_proc) | none | **system** | Hourly, leader only. Takes no input. Must stay a top-level statement: the procedure commits between sets, so it fails inside a transaction. Replaces pg_partman's background worker (#758). |
| 200 | `maintenance/partition-runway.service.ts:75` | prisma | `check` | partman.part_config, partman.show_partitions; partition parents and defaults | none | **system** | Hourly check. Table names come from partman config and are quoted with quoteQualified. |
| 201 | `maintenance/partition-runway.service.ts:79` | prisma | `check` | partman.part_config, partman.show_partitions; partition parents and defaults | none | **system** | Hourly check. Table names come from partman config and are quoted with quoteQualified. |
| 202 | `maintenance/partition-runway.service.ts:84` | prisma | `check` | partman.part_config, partman.show_partitions; partition parents and defaults | none | **system** | Hourly check. Table names come from partman config and are quoted with quoteQualified. |
| 203 | `maintenance/partition-runway.service.ts:90` | prisma | `check` | partman.part_config, partman.show_partitions; partition parents and defaults | none | **system** | Hourly check. Table names come from partman config and are quoted with quoteQualified. |
| 204 | `maintenance/trash-purge.service.ts:103` | prisma | `purgeExpired` | none (SET LOCAL, L101, L102); item (FOR UPDATE SKIP LOCKED, L103) | item ids from the expired-trash sweep | **system** | Trash purge cron. |
| 205 | `maintenance/trash-purge.service.ts:104` | prisma | `purgeExpired` | none (SET LOCAL, L101, L102); item (FOR UPDATE SKIP LOCKED, L103) | item ids from the expired-trash sweep | **system** | Trash purge cron. |
| 206 | `maintenance/trash-purge.service.ts:105` | prisma | `purgeExpired` | none (SET LOCAL, L101, L102); item (FOR UPDATE SKIP LOCKED, L103) | item ids from the expired-trash sweep | **system** | Trash purge cron. |
| 207 | `metrics/job-metrics.ts:166` | prisma | `query` | none (SET LOCAL, L162); job tables (L163) | none | **system** | Prometheus job queue gauges, install-wide counts. |
| 208 | `metrics/job-metrics.ts:167` | prisma | `query` | none (SET LOCAL, L162); job tables (L163) | none | **system** | Prometheus job queue gauges, install-wide counts. |
| 209 | `notifications/notifications-cron.service.ts:111` | prisma | `prune` | notification | none (retention sweep) | **system** | Retention cron. |
| 208a | `org-export/org-export.service.ts:98` | prisma | `claimNext` | org_export | none (queue claim) | **system** | Data export worker claim (#869). The statement comes from `common/fair-queue.ts`, same as the other job queues. Added without renumbering the rows below. |
| 208b | `common/fair-queue.ts:151` | prisma | `orgJobCounts` | import_job, offline_package, script_run, search_index_build, org_export | `orgId` from the operator route's org lookup (`operator/v1/orgs/:id/usage`) | **system** | Counts one org's queued and running jobs for the operator usage view. Read only. Added without renumbering the rows below. |
| 210 | `offline-package/offline-package.service.ts:131` | prisma | `claimNext` | offline_package | none (queue claim) | **system** | Worker claim. The statement comes from `common/fair-queue.ts`: oldest first, or organizations taking turns when there are many. |
| 211 | `osm/osm-scrub.service.ts:167` | prisma | `purgeScope` | observation | scope `osm:<hash>` from osm_query_cache | **system** | OSM cache scrub cron. Refuses any scope not matching `^osm:[A-Za-z0-9_-]+$`. |
| 212 | `osm/osm.service.ts:578` | prisma | `writeFeaturesToScope` | observation | scope `osm:<hash>` of the query | **system** | Shared OSM cache, content-addressed, public OpenStreetMap data. Not tenant data. |
| 213 | `osm/osm.service.ts:615` | prisma | `readFeaturesFromScope` | observation | scope `osm:<hash>` | **system** | Same shared OSM cache. |
| 214 | `postgis-live/postgis-live.service.ts:117` | pg | `probe` | external database catalog | service item id | **external** | Customer PostGIS, not the portal database. loadService(user, id, { edit: true }) checks canRead + canEdit. |
| 215 | `postgis-live/postgis-live.service.ts:133` | pg | `probe` | external database catalog | service item id | **external** | Customer PostGIS, not the portal database. loadService(user, id, { edit: true }) checks canRead + canEdit. |
| 216 | `postgis-live/postgis-live.service.ts:165` | pg | `probe` | external database catalog | service item id | **external** | Customer PostGIS, not the portal database. loadService(user, id, { edit: true }) checks canRead + canEdit. |
| 217 | `postgis-live/postgis-live.service.ts:346` | pg | `readFeatures` | external database table | service item id | **external** | loadService(user, id) checks canRead. |
| 218 | `postgis-live/postgis-live.service.ts:445` | pg | `tryConnection` | external database (SET, version) | host from request | **external** | testConnection: assertCanAuthorPostgis + assertPostgisHost allowlist. |
| 219 | `postgis-live/postgis-live.service.ts:446` | pg | `tryConnection` | external database (SET, version) | host from request | **external** | testConnection: assertCanAuthorPostgis + assertPostgisHost allowlist. |
| 220 | `postgis-live/postgis-live.service.ts:584` | pg | `applyStatementTimeout` | external database (set_config) | none | **external** | Pool setup for an item-checked external connection. |
| 221 | `postgis-live/postgis-table-preview.ts:41` | pg | `listGeometryTablesPreview` | external database catalog and counts | none | **external** | Called from probe (canEdit on the service item). |
| 222 | `postgis-live/postgis-table-preview.ts:49` | pg | `listGeometryTablesPreview` | external database catalog and counts | none | **external** | Called from probe (canEdit on the service item). |
| 223 | `public/ogc/records-core.ts:114` | prisma | `queryPublicRecords` | item | list scope from `publicListScope` (`?org=`) | **item-scoped** | Public OGC records bbox filter. Only public, live items, and only the named organization's when the list is held to one (the same limit the outer query has). |
| 224 | `public/public.controller.ts:1431` | prisma | `publicItemsFor` | item | ids from `item.findMany({ orgId, access: public })` | **item-scoped** | Public landing. Reads `template` only for rows already filtered to public items of the org. |
| 225 | `scripts/script-runner.worker.ts:163` | prisma | `pruneOldRuns` | script_run | none (retention) | **system** | Script runner worker. |
| 226 | `scripts/script-runner.worker.ts:183` | prisma | `claimOne` | script_run | none (queue claim) | **system** | Script runner worker. The statement comes from `common/fair-queue.ts`: oldest first, or organizations taking turns when there are many. |
| 227 | `scripts/script-schedule.service.ts:159` | prisma | `reconcile` | item (scripts) | none (all script items) | **system** | Schedule reconciler, install-wide. |
| 228 | `storage/feature-usage.ts:57` | prisma | `measureLayer` | observation | `data_layer:` scope of one layer, built from an item id and layer key the server read | **item-scoped** | Live feature count of one layer through the scope index. Called by the import job after a bulk write and by the nightly pass; returns a number only. |
| 229 | `storage/feature-usage.ts:68` | prisma | `measureLayer` | observation | same scope | **item-scoped** | Count of every stored version of the layer's features, to size the edit history. A number only. |
| 230 | `storage/feature-usage.ts:71` | prisma | `measureLayer` | layer_storage_usage | item id and layer key | **item-scoped** | Previous sample for the same layer. |
| 231 | `storage/feature-usage.ts:85` | prisma | `measureLayer` | observation | same scope | **item-scoped** | Average row size over at most 2000 rows of the layer (`LIMIT` bound as a parameter). |
| 232 | `storage/feature-usage.ts:93` | prisma | `measureLayer` | layer_storage_usage (INSERT ... ON CONFLICT DO UPDATE) | item id, layer key, the item's org | **item-scoped** | Stores the measure under the item's own org. |
| 233 | `storage/feature-usage.ts:119` | prisma | `refreshOrgFeatureTotals` | org_storage_usage, layer_storage_usage | org id of the layer just measured | **org-scoped** | Sum of one org's layer rows. |
| 234 | `storage/feature-usage.ts:135` | prisma | `forgetItemFeatureUsage` | layer_storage_usage | purged item id and its org | **item-scoped** | Purge path, after the item's observation rows are deleted. |
| 235 | `storage/feature-usage.ts:147` | prisma | `queueLayers` | layer_storage_usage, item | none (all data layer items) | **system** | Nightly pass, `runAsSystem`: adds a row per layer. Reads the item table only. |
| 236 | `storage/feature-usage.ts:156` | prisma | `queueLayers` | layer_storage_usage, item | none (rows whose item is gone) | **system** | Nightly pass: drops rows of purged items. |
| 237 | `storage/feature-usage.ts:180` | prisma | `runFeatureUsagePass` | layer_storage_usage | none (oldest measured first) | **system** | Nightly pass work list, 20 rows at a time. |
| 238 | `storage/feature-usage.ts:203` | prisma | `runFeatureUsagePass` | layer_storage_usage | none | **system** | Count of layers left for the next run. |
| 239 | `storage/feature-usage.ts:220` | prisma | `markMeasureFailed` | layer_storage_usage | item id and layer key from the work list | **system** | Nightly pass, `runAsSystem`: stamps a layer whose measure failed, with the error text bound as a parameter. |
| 239a | `storage/key-ownership.ts:113` | prisma | `assertGrantRate` | storage_upload_grant, storage_object | caller's own user id from the session | **system** | Counts the caller's presign grants from the last hour that no stored object answers to, and refuses a presign over the cap (#1236). Returns only a count. Runs as system work (`runAsSystem('upload-grant-rate')`) because it joins storage_upload_grant, which has no org column, to storage_object. It filters on the caller's user id and reads nothing but the count. |
| 239b | `storage/key-ownership.ts:153` | prisma | `withLargeGrantLock` | none (advisory lock) | caller's own user id from the session | **user-scoped** | Takes a transaction-scoped Postgres advisory lock named after the caller's user id, so two large-upload presigns from one person run one after the other and the open-upload cap (#1896) cannot be passed by parallel requests. Reads and writes no table. |
| 240 | `storage/key-ownership.ts:213` | prisma | `isKeyReferencedElsewhere` | item, feature_attachment | storage key | **system** | Cross-org reference check before deleting an object. Runs inside user delete requests and returns only a boolean. It runs as system work (`runAsSystem('key-referenced-elsewhere')`) since the org lock on item (RB-06 step 6): it must see every org or it may delete an object another org still references. |
| 241 | `storage/storage-ledger.service.ts:160` | prisma | `orgOfKey` | storage_object | object key | **system** | Owner check for keys in the older layout: the org found is only compared with the org that authorised the call, never returned. Needs every org's rows once row-level security is on (system connection). |
| 242 | `storage/storage-ledger.service.ts:224` | prisma | `touchRead` | storage_object | object key of a cached embedding the caller was just served | **item-scoped** | Notes the read time for the per-item embedding cap. The key comes from the imagery item the caller can read (after the read check and the storage owner check); at most one write per key every ten minutes. |
| 242a | `storage/storage-ledger.service.ts:258` | prisma | `recordAndReleaseHold` | org_storage_hold (DELETE) | object key and its owner org | **org-scoped** | Drops the upload's quota hold in the same transaction that writes the ledger row, filtered by org and key. |
| 243 | `storage/storage-ledger.service.ts:277` | prisma | `usage` | org_storage_usage | caller's org (`user.orgId`) | **org-scoped** | Storage usage read. The admin route reads only the caller's own org. |
| 244 | `storage/storage-ledger.service.ts:292` | prisma | `usage` | storage_object | caller's org (`user.orgId`) | **org-scoped** | Usage by kind for the same org, grouped. |
| 245 | `storage/storage-ledger.service.ts:340` | prisma | `recountOrg` | org_storage_usage (INSERT ... ON CONFLICT DO NOTHING) | org id from the reconcile | **system** | Daily reconcile, `runAsSystem`. One org per call. |
| 246 | `storage/storage-ledger.service.ts:343` | prisma | `recountOrg` | org_storage_usage (FOR UPDATE) | org id from the reconcile | **system** | Locks the totals row first so a concurrent upload is counted once. |
| 247 | `storage/storage-ledger.service.ts:345` | prisma | `recountOrg` | storage_object | org id from the reconcile | **system** | Sum of the org's live rows. |
| 248 | `storage/storage-ledger.service.ts:353` | prisma | `recountOrg` | org_storage_usage | org id from the reconcile | **system** | Sets the totals and the drift. All values bound. |
| 249 | `storage/storage-ledger.service.ts:374` | prisma | `liveRows` | storage_object | keys listed from the bucket | **system** | Reconcile page lookup, keys bound as one text array. |
| 250 | `storage/storage-ledger.service.ts:387` | prisma | `orgsWithUsage` | org_storage_usage, storage_object | none (all orgs) | **system** | Reconcile: which orgs to recount. |
| 251 | `storage/storage-ledger.service.ts:405` | prisma | `liveKeysOfOrg` | storage_object | org id from the reconcile | **system** | Reconcile: one org's live keys, paged by key. |
| 252 | `storage/storage-ledger.service.ts:421` | prisma | `recordInTx` | storage_object (INSERT ... ON CONFLICT DO NOTHING) | object key and its owner org | **org-scoped** | The owner org comes from the key's org segment or the item that authorised the upload, after the storage owner check. |
| 253 | `storage/storage-ledger.service.ts:433` | prisma | `recordInTx` | storage_object (UPDATE ... FROM a FOR UPDATE subquery) | object key and its owner org | **org-scoped** | Filtered by key and org, so another org's row is never changed. |
| 254 | `storage/storage-ledger.service.ts:453` | prisma | `markDeletedInTx` | storage_object | object key, plus the owner org unless the caller is system work | **system** | Delete hook. Filtered by org for org callers; sweeps filter by key only. |
| 255 | `storage/storage-ledger.service.ts:471` | prisma | `addToTotals` | org_storage_usage (INSERT ... ON CONFLICT DO UPDATE) | owner org of the row just changed | **org-scoped** | Increment in the same transaction as the object row. |
| 256 | `storage/storage-quota.service.ts:104` | prisma | `reserve` | org_storage_hold (INSERT ... ON CONFLICT DO UPDATE) | org id of the signed-in user, key built from it | **org-scoped** | Takes the hold for an upload, inside the org-row lock of `lockAndRead`. |
| 257 | `storage/storage-quota.service.ts:134` | prisma | `settle` | org_storage_hold | org id and the upload key | **org-scoped** | Reads this upload's own hold. |
| 258 | `storage/storage-quota.service.ts:138` | prisma | `settle` | storage_object | org id and the upload key | **org-scoped** | Reads the size already recorded for the key, in this org only. |
| 259 | `storage/storage-quota.service.ts:150` | prisma | `settle` | org_storage_hold (INSERT ... ON CONFLICT DO UPDATE) | org id and the upload key | **org-scoped** | Holds the extra bytes it found room for, in the same transaction as the check. |
| 260 | `storage/storage-quota.service.ts:168` | prisma | `release` | org_storage_hold | org id and key | **org-scoped** | Drops one hold. |
| 261 | `storage/storage-quota.service.ts:186` | prisma | `assertRoom` | org_storage_usage, org_storage_hold | org id of the signed-in user | **org-scoped** | Used plus held bytes of one org, for a job estimate. Read only. |
| 262 | `storage/storage-quota.service.ts:200` | prisma | `snapshot` | org_storage_usage, org_storage_hold | org id | **org-scoped** | Used and held bytes of one org. Read only. |
| 263 | `storage/storage-quota.service.ts:231` | prisma | `evaluateThresholds` | org_storage_usage | org id | **org-scoped** | Stores the announced level, inside the org-row lock. |
| 264 | `storage/storage-quota.service.ts:236` | prisma | `evaluateThresholds` | org_usage_event | org id | **org-scoped** | Writes one event for a mark crossed. |
| 265 | `storage/storage-quota.service.ts:286` | prisma | `expiredHolds` | org_storage_hold | none (every org's holds past their time) | **system** | Hold sweep, `runAsSystem`: lists holds to settle. Read only. |
| 266 | `storage/storage-quota.service.ts:296` | prisma | `dropHold` | org_storage_hold | hold id the sweep just read | **system** | Hold sweep: drops a hold whose object is not in the store. |
| 267 | `storage/storage-quota.service.ts:309` | prisma | `lockAndRead` | org_storage_usage (INSERT ... ON CONFLICT DO NOTHING) | org id | **org-scoped** | Makes sure the org's totals row exists before it is locked. |
| 268 | `storage/storage-quota.service.ts:312` | prisma | `lockAndRead` | org_storage_usage (FOR UPDATE) | org id | **org-scoped** | Locks the org's totals row: every limit decision for one org runs one after another. |
| 290 | `storage/history-retention.service.ts:98` | prisma | `runOrg` | layer_storage_usage | org id read from org_entitlement | **system** | Nightly history retention: the org's layers that hold earlier versions. |
| 291 | `storage/history-retention.service.ts:125` | prisma | `trimLayer` | observation (DELETE) | layer scope built from a layer_storage_usage row of an org with a retention setting | **system** | Deletes versions older than the cutoff that a newer version already replaced, in batches. Never the latest version and never a create row. |
| 269 | `storage/storage-quota.service.ts:315` | prisma | `lockAndRead` | org_storage_hold | org id, optionally excluding one key | **org-scoped** | Sum of the org's other holds, expired ones included until the sweep settles them. |
| 270 | `storage/storage-usage-reconcile.service.ts:540` | prisma | `findMissing` | storage_object | org id from the reconcile | **system** | Count of the org's live rows older than the walk. |
| 271 | `storage/storage-usage-reconcile.service.ts:590` | prisma | `loadSmallReferenceMaps` | item, group, user, organization | none (URL pattern bound as a parameter) | **system** | Reconcile: which org owns each older public image key. Read once per run; nothing is returned to a user. |
| 272 | `storage/storage-usage-reconcile.service.ts:630` | prisma | `attribute` | storage_object | keys listed from the bucket | **system** | Reconcile: owner of an older key from a deleted ledger row. |
| 273 | `storage/storage-usage-reconcile.service.ts:633` | prisma | `attribute` | feature_attachment, item | keys listed from the bucket | **system** | Reconcile: owner of an older attachment key, served by feature_attachment_storage_key_idx. |
| 274 | `storage/storage-usage-reconcile.service.ts:647` | prisma | `attribute` | item | keys listed from the bucket | **system** | Reconcile: owner of an older file key, one containment probe per key (item_data_gin, storage_ref index). |
| 258a | `storage/storage-usage-reconcile.service.ts:476` | prisma | `loadWideMap` | item, item_data_snapshot, analysis_job, form_submission | keys listed from the bucket | **system** | Reconcile: owner of an older key that only appears inside item JSON, a data snapshot, a form response or an unfinished job's params. One regexp scan per run, only in the first fill and an explicit backfill; nothing is returned to a user. |
| 258b | `storage/storage-usage-reconcile.service.ts:475` | prisma | `loadWideMap` | none | none (constant statement) | **system** | Raises the statement timeout for that one transaction (`SET LOCAL`). |
| 275 | `storage/storage.controller.ts:531` | prisma | `findItemIdOwningKey` | item | storage key from the URL | **item-scoped** | StorageController download. Runs as system work (`runAsSystem('storage-key-owner')`) since the org lock on item (RB-06 step 6): the jsonb containment test cannot use its index through a policy. The returned id is then read back as the caller and checked with ItemsService.get + canRead (signed in) or `access = public` (anonymous) before any bytes are sent. |
| 276 | `tile-layer/pyramid.worker.ts:169` | prisma | `reclaimStaleTilings` | item | none (stale sweep) | **system** | Pyramid worker. |
| 277 | `tile-layer/pyramid.worker.ts:185` | prisma | `reclaimStaleTilings` | item | none (stale sweep) | **system** | Pyramid worker. |
| 278 | `tile-layer/pyramid.worker.ts:222` | prisma | `claimNext` | item | none (queue claim) | **system** | Pyramid worker. |
| 279 | `tile-layer/pyramid.worker.ts:261` | prisma | `beatHeartbeat` | item | claimed item id | **system** | Pyramid worker. |
| 280 | `tile-layer/pyramid.worker.ts:557` | prisma | `applyPatch` | item | claimed item id | **system** | Pyramid worker. |
| 281 | `tile-layer/pyramid.worker.ts:565` | prisma | `applyPatch` | item | claimed item id | **system** | Pyramid worker. |
| 282 | `tile-layer/pyramid.worker.ts:582` | prisma | `clearTilingError` | item | claimed item id | **system** | Pyramid worker. |
| 283 | `tile-layer/pyramid.worker.ts:590` | prisma | `clearTilingError` | item | claimed item id | **system** | Pyramid worker. |
| 284 | `tile-layer/pyramid.worker.ts:625` | prisma | `markFailed` | item | claimed item id | **system** | Pyramid worker. |
| 285 | `tools/recipe-runner.service.ts:546` | prisma | `runSelectionInternal` | observation (through composed CTEs) | target and step source item ids from the recipe | **item-scoped** | items.get(target) + assertFullyReadableLayer on the target and on every step dependency (items.get + isFeatureReadLimited). |
| 286 | `tools/recipe-runner.service.ts:1174` | prisma | `filterByCorridor` | none (PostGIS on bound values) | none | **system** | Pure computation on request features. Reads no table. |
| 287 | `tools/recipe-runner.service.ts:1209` | prisma | `buildAnchorBuffers` | none (PostGIS on bound values) | none | **system** | Pure computation. Reads no table. |
| 288 | `tools/recipe-runner.service.ts:1334` | prisma | `computeAoiBbox` | observation | AOI layer item id from the request | **item-scoped** | Sign-in required, then ItemsService.isFeatureReadLimited (runs items.get, refuses row or area limited shares). |
| 289 | `tools/recipe-runner.service.ts:1352` | prisma | `computeAoiBbox` | observation | AOI layer item id from the request | **item-scoped** | Sign-in required, then ItemsService.isFeatureReadLimited (runs items.get, refuses row or area limited shares). |
| 292 | `maintenance/partition-maintenance.service.ts:61` | pg | `run` | partman.part_config and the partition sets it lists (CALL partman.run_maintenance_proc) | none | **system** | Multi mode only: the table owner's own connection (`withOwnerClient`), because neither restricted login can create partitions. Takes no input. |
| 293 | `common/tenant-pool.ts:275` | pg | `checkout` | none (SELECT set_config of the three session settings) | the caller's tenant context, validated as UUIDs before use and sent as bound values | **system** | The stamp written at each connection checkout. The only file allowed to name `gratis.org_id`, `gratis.ctx` and `gratis.user_id` (checked by `check-raw-sql.mjs`). |
| 294 | `common/public-credits.ts:41` | prisma | `fillPublicCredits` | item, user, organization (through `gg_public_item_credits`, which runs with its owner's rights) | item ids already read by the caller's public query | **system** | Names the owner and the org of public items for public pages that cross orgs, since the lock (RB-06 step 6) shows a caller only its own user and organization rows. The function answers only for public items that are not in the trash and returns username, full name, avatar and org name; nothing for an unstamped connection. |
| 295 | `common/public-org.ts:80` | prisma | `publicOrgById` | organization (through `gg_org_by_id`, which runs with its owner's rights) | org id from the request host or a public `?orgId=`, shape-checked as a UUID | **system** | Public fields of one org (name, landing page, state, embed origins, search indexing). One id in, at most one row out, named columns only, nothing for an unstamped connection. |
| 296 | `common/public-org.ts:93` | prisma | `publicOrgBySlug` | organization (through `gg_org_by_slug`, which runs with its owner's rights) | `?org=` slug or the request host, bound as a value | **system** | Same public fields, found by slug. |
| 297 | `data-layer/observation-ddl.ts:29` | prisma | `createObservationTextIndex` | observation (index DDL, in the owner-rights function `gg_create_observation_text_index`) | index name, field and layer scope, all passed as bound values | **item-scoped** | The function checks the name pattern, the field and the scope shape, then that the scope's item belongs to the stamped org (an unstamped login must be the owner, a superuser or BYPASSRLS). Callers: search index reconcile and geocoder rebuildIndexes. |
| 299 | `org-memberships/org-memberships.service.ts:27` | prisma | `forSubject` | user, organization (through `gg_memberships_for_subject`, which runs with its owner's rights) | the verified token subject, bound as a value | **system** | Run stamped as anonymous; the function reads across organizations with its owner's rights. The slug and display name of each organization where this login has a working member row. No role, e-mail or member id. |
| 298 | `data-layer/observation-ddl.ts:40` | prisma | `dropObservationIndex` | observation (index DDL, in the owner-rights function `gg_drop_observation_index`) | index name, as a bound value | **item-scoped** | The function checks the name pattern, that the index is on observation, and reads the scope back from the index predicate to run the same org check. Callers: search index reconcile and orphan sweep, geocoder rebuildIndexes and item purge. |
| 300 | `common/host-context.middleware.ts:136` | prisma | `resolveCustom` | org_custom_domain, organization (through `gg_org_for_custom_host`, which runs with its owner's rights) | the request's forwarded host after it passed `normalizeCustomHostname` and matched itself, bound as a value | **system** | Run stamped as anonymous (the address is how the org is found, so there is none yet; the function refuses an unstamped connection). Answers only for a domain whose DNS check passed (verified or active). One row: org id, slug, org state. A pending or failed claim returns nothing. |
| 301 | `custom-signin/custom-signin.service.ts:136` | prisma | `redeem` | custom_login_code, custom_session, org_custom_domain, user (through `gg_custom_login_redeem`, which runs with its owner's rights) | the code and state sent to the custom host (hashed), the request's own host, a fresh session hash, all bound | **system** | Run stamped as anonymous (nobody is known yet). One statement marks the code used and inserts the session, only if the code is unused, unexpired, made for this host and state, the domain is still verified for the code's org, and the member is enabled. Returns org id and member id. |
| 302 | `custom-signin/custom-signin.service.ts:163` | prisma | `resolve` | custom_session, org_custom_domain, user (through `gg_custom_session_member`) | session hash from the cookie, the request's host and host org, bound | **system** | Anonymous stamp. Returns the member of one live session only when host and org match the stored session, the domain is still verified and the member is enabled. |
| 303 | `custom-signin/custom-signin.service.ts:154` | prisma | `resolve` | custom_session (through `gg_custom_session_touch`) | same as above | **system** | Anonymous stamp. Pushes one session's sliding expiry forward, never past its absolute limit, with the same host and org match. |
| 304 | `public/open-data.controller.ts:170` | prisma | `indexing` | org_custom_domain (through `gg_org_primary_host`, which runs with its owner's rights) | the org id of the org the request's address names, already resolved | **system** | Public. Which custom address is the org's primary one (oldest verified, not failing), for canonical links, the sitemap and robots.txt. One org id in, at most one hostname out; nothing for an unstamped connection. |
| 305 | `data-layer/layer-rules-sources.ts:61` | prisma | `itemIdsWithSublayerLabel` | item (SELECT id, live data layers of one org whose sublayer label is in a bound list) | org id from the layer owner's principal, labels from the rule names, both bound values; the enum value and the casts are fixed text | **org-scoped** | Finds the items a layer rule's source name may mean by sublayer label. Returns ids only; the caller then reads the items with the layer owner's visibility filter, so nothing here widens access. Callers: DataLayerFeaturesService.loadRuleSources and ItemsService.assertLayerRulesOnSave. |
| 306 | `data-layer/restore/restore-apply.service.ts:253` | prisma | `heads` | observation | scope from the item and layer ids after the access check; record ids from the chosen records, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Reads each record's current version, in the log's own read order, to guard the write. |
| 307 | `data-layer/restore/restore-apply.service.ts:267` | prisma | `byId` | observation | scope as above; version ids read from the frozen records, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Reads the versions before and after the mistaken edits. |
| 308 | `data-layer/restore/restore-apply.service.ts:279` | prisma | `beforeTime` | observation | scope as above; record ids and times from the frozen records, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Reads what a deleted record looked like just before it was deleted. |
| 309 | `data-layer/restore/restore-apply.service.ts:298` | prisma | `othersEdited` | observation | scope as above; record ids from the chosen records, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Finds records somebody other than the mistaken editors wrote to. |
| 310 | `data-layer/restore/restore-apply.service.ts:334` | prisma | `insertRows` | restore_run_row | run id just made; org id from the caller; record ids from the chosen records, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Records what was written, or why nothing was, for each record. |
| 311 | `data-layer/restore/restore-apply.service.ts:378` | prisma | `apply` | restore_run | org, user, item and layer from the caller and the route; period from the search, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Starts a run, waiting in the queue when it is for more than 500 records. |
| 312 | `data-layer/restore/restore-apply.service.ts:387` | prisma | `apply` | restore_run_pick | run id just made; org id from the caller; the chosen records as read from the person's own search, bound as JSON | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Keeps the chosen records of a queued restore with the run, so the search may expire meanwhile. |
| 313 | `data-layer/restore/restore-apply.service.ts:412` | prisma | `apply` | restore_run | run id just made, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Marks the run partial when a chunk fails. |
| 314 | `data-layer/restore/restore-apply.service.ts:418` | prisma | `apply` | restore_run | run id just made, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Marks the run applied. |
| 315 | `data-layer/restore/restore-apply.service.ts:509` | prisma | `writtenByThisSearch` | observation, restore_run, restore_run_row | search id from the caller; scope as above; version ids read from the records of the chunk, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Finds records whose newest version an earlier restore or undo of the same search wrote, so a retry says so. |
| 316 | `data-layer/restore/restore-apply.service.ts:536` | prisma | `mistakesFor` | observation | scope as above; record ids and times from the frozen records, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Reads each chosen record's versions since the first mistaken edit, to work out what the mistaken edits changed. |
| 317 | `data-layer/restore/restore-apply.service.ts:598` | prisma | `applyChunk` | restore_run | run id, bound; the worker's claim, when a worker runs it, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Stamps the run as making progress and stops the chunk if the run is no longer applying (an undo or a stop has come in) or another worker holds it. |
| 318 | `data-layer/restore/restore-apply.service.ts:841` | prisma | `applyChunk` | restore_run | run id, bound; counts built in code from the chunk, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Adds the chunk's counts to the run in the chunk's own transaction, so the counts never lag the records. |
| 319 | `data-layer/restore/restore-apply.service.ts:933` | prisma | `getRun` | restore_run | run id from the route, item and layer from the route, all bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Finds a run of this layer by id, with the names of who ran and who undid it, and how far a background undo has got. Whoever passes the access check may read it; another layer's or organization's run id gets 404. |
| 320 | `data-layer/restore/restore-apply.service.ts:1011` | prisma | `runRows` | restore_run_row | run id from a run the person owns; paging cursor bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. One page of what the run did. |
| 321 | `data-layer/restore/restore-apply.service.ts:1076` | prisma | `undo` | restore_run | run id from the route, item and layer from the route, the caller's id, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Claims the run for one undo at a time (any person who passes the access check may undo), or takes over one with no progress for ten minutes that no worker owns. Marks the run as being undone. |
| 322 | `data-layer/restore/restore-apply.service.ts:1093` | prisma | `undo` | restore_run_row | run id from a run the person owns, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Counts the records still to undo, to decide whether the undo runs now or in the background. |
| 323 | `data-layer/restore/restore-apply.service.ts:1097` | prisma | `undo` | restore_run | run id from the route, the caller's id, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Hands a big undo to the background worker. |
| 324 | `data-layer/restore/restore-apply.service.ts:1134` | prisma | `undoLoop` | restore_run | run id from the route, the caller's id, bound; the worker's claim, when a worker runs it, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Inside each chunk of the undo, checks the claim is still this person's (and this worker's) and stamps progress; stops the undo otherwise. |
| 325 | `data-layer/restore/restore-apply.service.ts:1145` | prisma | `undoLoop` | restore_run_row | run id from a run the person owns, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Reads the next records the run wrote and not yet undone. |
| 326 | `data-layer/restore/restore-apply.service.ts:1295` | prisma | `undoLoop` | restore_run_row | run id from a run the person owns; record ids from the rows just read, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Records what undo did with each record. |
| 327 | `data-layer/restore/restore-apply.service.ts:1317` | prisma | `undoLoop` | restore_run_row | run id from a run the person owns, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Counts what undo did, from the rows. |
| 328 | `data-layer/restore/restore-apply.service.ts:1322` | prisma | `undoLoop` | restore_run | run id from a run the person owns, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Marks the run undone, only for the person who holds the claim, and stores the counts. |
| 329 | `data-layer/restore/restore-apply.service.ts:1345` | prisma | `cancel` | restore_run | run id from the route, item and layer from the route, bound; the caller's name, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Stops a restore that waits or runs in the background. Records already written stay (the run becomes partial and can be undone). |
| 330 | `data-layer/restore/restore-apply.service.ts:1364` | prisma | `cancel` | restore_run_pick | run id from the route, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Drops the kept choice of a stopped restore. |
| 331 | `data-layer/restore/restore-apply.service.ts:1375` | prisma | `claimJob` | restore_run | none (the worker takes whichever run waits, oldest first, under row locks that skip those already taken) | **system** | Restore to a time, background worker. Runs with no organization set and only reads run ids and their own org, item and layer ids back, then does the work inside that organization. Takes the oldest waiting restore or undo, or one whose worker went quiet for two minutes, and names the worker that holds it. |
| 332 | `data-layer/restore/restore-apply.service.ts:1429` | prisma | `beat` | restore_run | run id and claim from the job just taken, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Says the worker is still on a job. |
| 333 | `data-layer/restore/restore-apply.service.ts:1436` | prisma | `failJob` | restore_run | run id and claim from the job just taken, bound; the note is fixed text from code | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Ends a job that cannot go on as partial, with a note. |
| 334 | `data-layer/restore/restore-apply.service.ts:1441` | prisma | `failJob` | restore_run_pick | run id from the job just taken, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Drops the job's kept choice. |
| 335 | `data-layer/restore/restore-apply.service.ts:1469` | prisma | `runJob` | restore_run_pick | run id from the job just taken, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Reads the job's kept choice of records. |
| 336 | `data-layer/restore/restore-apply.service.ts:1484` | prisma | `runJob` | restore_run_row | run id from the job just taken, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Reads which records an earlier try of the same job already handled, so none is written twice. |
| 337 | `data-layer/restore/restore-apply.service.ts:1507` | prisma | `runJob` | restore_run | run id and claim from the job just taken, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Marks the restore applied, only for the worker that holds it. |
| 338 | `data-layer/restore/restore-apply.service.ts:1510` | prisma | `runJob` | restore_run_pick | run id from the job just taken, bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Drops the job's kept choice. |
| 339 | `data-layer/restore/restore-diff.service.ts:106` | prisma | `withLimit` | none (a session setting) | a fixed number from code, bound | **item-scoped** | Restore to a time, read side. Only the layer's owner and an admin of the same organization reach it (`RestoreController.authorize`: same org, `sharing.canAdmin`). Sets the statement limit for the transaction. Reads no table. |
| 340 | `data-layer/restore/restore-diff.service.ts:129` | prisma | `limited` | none (a session setting) | a fixed number from code, bound | **item-scoped** | Restore to a time, read side. Only the layer's owner and an admin of the same organization reach it (`RestoreController.authorize`: same org, `sharing.canAdmin`). Sets the statement limit for the transaction (`set_config(..., true)`, so it ends with it). Reads no table. |
| 341 | `data-layer/restore/restore-diff.service.ts:130` | prisma | `limited` | observation (counts the layer's edited records in the period) | scope from the item and layer ids after the owner or admin check; period, person and caps are bound | **item-scoped** | Restore to a time, read side. Only the layer's owner and an admin of the same organization reach it (`RestoreController.authorize`: same org, `sharing.canAdmin`). Size guard before the diff. Refuses a search over 20,000 records. |
| 342 | `data-layer/restore/restore-diff.service.ts:178` | prisma | `summary` | observation, through the diff query | same scope and bound filters | **item-scoped** | Restore to a time, read side. Only the layer's owner and an admin of the same organization reach it (`RestoreController.authorize`: same org, `sharing.canAdmin`). One pass over the diff: counts by kind and by editor. |
| 343 | `data-layer/restore/restore-diff.service.ts:235` | prisma | `changes` | observation, through the diff query | same scope and bound filters; the paging cursor is bound | **item-scoped** | Restore to a time, read side. Only the layer's owner and an admin of the same organization reach it (`RestoreController.authorize`: same org, `sharing.canAdmin`). One page of changed records, in record id order. |
| 344 | `data-layer/restore/restore-diff.service.ts:276` | prisma | `recordNames` | observation | same scope; the record ids are the page just read; the field name comes from the layer's own schema, bound | **item-scoped** | Restore to a time, read side. Only the layer's owner and an admin of the same organization reach it (`RestoreController.authorize`: same org, `sharing.canAdmin`). Reads each record's name (the layer's name-like field) from its newest version that is not a deletion. |
| 345 | `data-layer/restore/restore-diff.service.ts:304` | prisma | `present` | observation (who else wrote a version of the page's records) | same scope; the record ids are the page just read | **item-scoped** | Restore to a time, read side. Only the layer's owner and an admin of the same organization reach it (`RestoreController.authorize`: same org, `sharing.canAdmin`). Second statement of the page, same transaction. |
| 346 | `data-layer/restore/restore-diff.service.ts:319` | prisma | `present` | observation, restore_run, restore_run_row | same scope; the newer version ids are read from the page just read, bound | **item-scoped** | Restore to a time, read side. Only the layer's owner and an admin of the same organization reach it (`RestoreController.authorize`: same org, `sharing.canAdmin`). Finds newer versions that a restore or an undo wrote, so the list says so. |
| 347 | `data-layer/restore/restore-diff.service.ts:369` | prisma | `sessions` | observation | same scope and period, bound | **item-scoped** | Restore to a time, read side. Only the layer's owner and an admin of the same organization reach it (`RestoreController.authorize`: same org, `sharing.canAdmin`). Edits per person per minute under the statement limit; grouped into sessions in code. Period is at most 31 days. |
| 348 | `data-layer/restore/restore-search.service.ts:165` | prisma | `create` | none (a session setting) | a fixed number from code, bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Sets the statement limit for the transaction. Reads no table. |
| 349 | `data-layer/restore/restore-search.service.ts:167` | prisma | `create` | none (an advisory lock) | the caller's user id, bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. One create per person at a time, so the limit of three holds. Released at the end of the transaction. |
| 350 | `data-layer/restore/restore-search.service.ts:168` | prisma | `create` | observation (counts the edited records in the period) | scope from the item and layer ids after the access check; period and person are bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Size guard: refuses a search over the cap. |
| 351 | `data-layer/restore/restore-search.service.ts:171` | prisma | `create` | restore_search | the caller's user id, bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Keeps each person's newest three open searches; deletes only their own older ones. |
| 352 | `data-layer/restore/restore-search.service.ts:177` | prisma | `create` | restore_search | the caller's organization id, bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Reads the organization's open searches, least recently used first, to find idle ones to close. |
| 353 | `data-layer/restore/restore-search.service.ts:188` | prisma | `create` | restore_candidate | ids of this organization's idle searches, read by the previous statement | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Frees the copies of a search closed to make room. |
| 354 | `data-layer/restore/restore-search.service.ts:191` | prisma | `create` | restore_search | ids of this organization's idle searches, read above | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Marks those searches closed (idle for an hour or more), so their owners are told why. |
| 355 | `data-layer/restore/restore-search.service.ts:195` | prisma | `create` | restore_search | org and user ids from the caller, item and layer from the route, all bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Inserts the search row. |
| 356 | `data-layer/restore/restore-search.service.ts:201` | prisma | `create` | restore_candidate, observation (through the diff query) | search id just made; scope and filters bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Copies the diff of the period into the frozen search, in the same transaction. |
| 357 | `data-layer/restore/restore-search.service.ts:211` | prisma | `create` | restore_search | search id just made, bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Stores the candidate count. |
| 358 | `data-layer/restore/restore-search.service.ts:247` | prisma | `get` | restore_search | search id from the route, user id from the caller, item and layer from the route, all bound; also requires not expired | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Finds the person's own live search for this layer; anyone else gets 404. A search closed to make room says so. |
| 359 | `data-layer/restore/restore-search.service.ts:271` | prisma | `get` | restore_search | the id of the search just read, bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Notes the search is in use, at most once a minute. |
| 360 | `data-layer/restore/restore-search.service.ts:289` | prisma | `discard` | restore_search | search id from the route and the caller's user id, bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Deletes the person's own search (its candidates cascade). |
| 361 | `data-layer/restore/restore-search.service.ts:340` | prisma | `pick` | restore_candidate | search id from a search the person owns; filters, record ids and exclusions bound | **item-scoped** | Restore to a time, the writer. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`); the search and the run are bound to the person who ran them. Runs under the layer's lock. Reads the records the person chose, at most 501. |
| 362 | `data-layer/restore/restore-search.service.ts:354` | prisma | `summary` | restore_candidate | search id from a search the person owns; filters bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Counts by kind and by person from the frozen copy. |
| 363 | `data-layer/restore/restore-search.service.ts:409` | prisma | `changes` | restore_candidate | search id from a search the person owns; filters and paging cursor bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. One page from the frozen copy. |
| 364 | `data-layer/restore/restore-search.service.ts:450` | prisma | `compare` | restore_candidate | search id from a search the person owns; record id from the route (must be a uuid), bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Finds the three version ids of one record in the frozen search. |
| 365 | `data-layer/restore/restore-search.service.ts:469` | prisma | `compare` | observation | scope from the item and layer ids after the access check; the version ids were read from the frozen search, bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Reads those three versions (values and place) to show them side by side. |
| 366 | `data-layer/restore/restore-search.service.ts:568` | prisma | `tile` | restore_candidate | search id from a search the person owns; tile numbers and filters bound | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Map tile of counted groups. Private, never cached. |
| 367 | `data-layer/restore/restore-search.service.ts:580` | prisma | `tile` | restore_candidate | same as above | **item-scoped** | Restore to a time, frozen search. Only the layer's owner and an admin of the same organization reach it (`authorizeRestore`: same org, `sharing.canAdmin`), and the search is bound to the person who ran it. Map tile of the records themselves and the old place of moved ones. Private, never cached. |
| 368 | `data-layer/restore/restore-search.service.ts:612` | prisma | `sweep` | restore_search | none (no input) | **system** | Restore to a time, frozen search. Cron, leader only: deletes searches past expires_at. |
| 369 | `data-layer/restore/restore-search.service.ts:616` | prisma | `sweep` | restore_search, item | none (no input) | **system** | Restore to a time, frozen search. Cron, leader only: finds searches whose layer is no longer in its item. |
| 370 | `data-layer/restore/restore-search.service.ts:628` | prisma | `sweep` | restore_search | ids read by the previous statement, bound | **system** | Restore to a time, frozen search. Cron, leader only: deletes those searches. |
| 371 | `data-layer/move-state.controller.ts:106` | prisma | `liveRows` | observation | item and layer of a move the caller may change in full (replace-import right), scope from `dataLayerScope` | **item-scoped** | Read only, inside the item row lock: counts the live features of the layer so a verified step must have compared exactly that many. All values bound. |
| 371a | `data-layer/move-start-check.ts:24` | prisma | `isOpenToOthers` (one hop) | item, item_share | the layer's own id and org from the locked item row, in the transaction that starts a move the caller may change in full | **item-scoped** | Read only, inside the item row lock: finds items of the same org whose data mentions the layer, and whether each is shared, so a copy never starts on a layer others can reach. All values bound. |
| 371b | `data-layer/move-start-check.ts:39` | prisma | `isOpenToOthers` (two hops) | item, item_share | ids found by the one hop query, same org | **item-scoped** | Read only: is any shared item mentioning one of those items (a shared collection pointing at a private map that holds the layer). All values bound. |
| 371c | `data-layer/move-exposure-warning.service.ts:34` | prisma | `findExposed` | item | none (system sweep, runs as system, read only, log only) | **system** | Finds data layers with an open move whose access is not private and warns in the log with their ids. Returns ids only; no value is user supplied. |

## Keeping this up to date

`scripts/check-raw-sql.mjs` runs in the CI `verify` job. It counts the
sites above per file and compares with `scripts/raw-sql-baseline.json`.

When you add, move or remove a raw SQL call:

1. Add or remove its row here: file, function, tables, where the id
   comes from, class, and the check that protects it. A new `GAP` needs
   an issue.
2. Run `node scripts/check-raw-sql.mjs --update` and commit the new
   baseline with the code and this file.
3. When code above a site moves it to another line, correct the line in
   its row (`--list` prints the current ones). The check names each
   row that is out of date.

`node scripts/check-raw-sql.mjs --list` prints every site as
`file:line kind`. The totals at the top of this page must match its
last line.
