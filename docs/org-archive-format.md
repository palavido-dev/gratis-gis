# Organization archive format

Format `gratisgis-org-archive`, version **1.0**. This is the file an
organization takes with it: one zip holding everything the organization
owns, in plain files, with a checksum for each. It backs the "no lock-in"
promise, and it is how an organization moves between GratisGIS installs
(including from a hosted one to a self-hosted one).

It is not the install-level backup (`backup/`), which holds every
organization together and is restored as a whole. It is also not the
GIS data export in [data-export.md](./data-export.md), which writes layers in
Shapefile, GeoPackage and similar formats for use in other tools. An
archive is for putting the organization back into GratisGIS; it also
reads fine without GratisGIS (JSON and GeoParquet).

## Making an archive

An organization admin starts it from the API, the same way as a data
export, with `formats: ["archive"]` and `scope: "org"`:

```
POST /api/org-exports   { "scope": "org", "formats": ["archive"] }
```

It uses the same job, queue, progress, 7 day retention and 15 minute
download links as the data export, runs in portal-worker, never counts
against storage limits, and works while the organization is read only or
suspended (admins only). The archive stands alone: it cannot be combined
with layer formats.

Work is kept in a staging directory named after the job, under
`ORG_EXPORT_WORK_DIR` (the system temp directory when unset). Items are
staged one at a time and each finished item is recorded, so a job that
is picked up again after the worker was killed carries on from the items
already staged. Stored files are copied again and the zip is rewritten,
so a resume saves the reading of layers, which is the slow part. Point
`ORG_EXPORT_WORK_DIR` at a volume that survives a restart if you want
resume to work across one. Plan for free disk of about the size of the
layer files plus the size of the finished zip.

## Layout

```
manifest.json                 version, counts, every file with size and SHA-256,
                              layers, objects, exclusions, warnings
README.txt
org.json                      name, slug, landing page, time zone, embed origins,
                              onboarding state, notification templates
users.json                    people, with capability overrides
groups.json                   groups with their members
api-keys.json                 names, prefixes, scope and dates. Never the keys.
map-icons.json                uploaded map icons
audit.jsonl                   the organization audit log, one event per line
items/<itemId>/item.json      the item: owner, type, title, tags, settings, access,
                              sharing (shares), and for a data layer its layers
items/<itemId>/layers/<n>-<layerId>.parquet   features of one layer or table (GeoParquet)
items/<itemId>/attachments.jsonl              attachments of the item's features
items/<itemId>/comments.json                  comment threads and comments
items/<itemId>/submissions.jsonl              form answers (form items)
objects/<n>                   stored files: uploads, attachments, thumbnails, icons
```

This differs from the first sketch in RB-20 in three places, on purpose:
sharing sits inside each `item.json` (so an item is one unit that can be
staged and resumed), comments and form answers sit with their item, and
stored files sit in one flat `objects/` folder named in the manifest.
A file can be named by several rows (the same upload used twice) and older
files are named only by a key in item settings, so a flat folder keyed by the
object's old key is simpler and cannot lose one.

All dates are ISO 8601 strings. All ids are the ones the source install used.
Coordinates are longitude and latitude (EPSG:4326).

### `manifest.json`

```json
{
  "format": "gratisgis-org-archive",
  "version": "1.0",
  "createdAt": "2026-11-29T14:00:00.000Z",
  "portalVersion": "1.8.0",
  "organization": { "id": "...", "slug": "acme", "name": "Acme" },
  "counts": { "users": 0, "groups": 0, "items": 0, "layers": 0, "features": 0,
              "attachments": 0, "objects": 0, "objectBytes": 0, "...": 0 },
  "entries":  [ { "path": "items/.../item.json", "size": 123, "sha256": "..." } ],
  "layers":   [ { "itemId": "...", "id": "parcels", "name": "Parcels",
                  "geometryType": "polygon", "featureCount": 130,
                  "entry": "items/.../layers/000-parcels.parquet",
                  "idColumn": "global_id", "geometryColumn": "geometry",
                  "columns": [ { "field": "acres", "column": "acres", "encoding": "number" } ] } ],
  "objects":  [ { "key": "item-file/o/<org>/<uuid>", "kind": "item-file",
                  "entry": "objects/00000001", "size": 13 } ],
  "exclusions": [ { "what": "...", "why": "..." } ],
  "warnings": [ "..." ],
  "externalReferences": [ "<id of a public item of another organization>" ]
}
```

`entries` lists every file in the zip except `manifest.json` itself. A reader
must check each file's SHA-256 before trusting it. `exclusions` is the list of
what is deliberately not in the archive, in words.

### Layer files

Each layer is one GeoParquet file: a `global_id` column (the feature's stable
id), one column per layer field, and for layers with geometry a WKB `geometry`
column with the GeoParquet `geo` metadata (EPSG:4326, the GeoParquet default).
Tables have no geometry column. The manifest records the real column names
(a field called `geometry` moves the synthetic column to `_geometry`) and how
each column is stored:

| `encoding` | stored as |
| --- | --- |
| `number` | DOUBLE |
| `boolean` | BOOLEAN |
| `text` | text, as the layer stored it (dates stay ISO text) |
| `json` | JSON text. Multi-select values are a JSON array. |

A value that does not fit its declared field type (text in a number field) is
written empty and counted in the manifest warnings. Editor tracking (who made
and last edited each feature, and when) and edit history are not carried; an
imported feature records the import as its creation.

### Stored files

`objects.key` is the key the file had on the source install, in either layout
(`<kind>/o/<orgId>/<uuid>` or the older `<kind>/<uuid>`). Item settings, thumbnails,
form answers and attachments name files by those keys. The archive finds them by
reading every string in those rows and also takes every file the storage ledger lists
for the organization, so a file that only an older row names is not missed. A key that
names another organization, or a file that is missing or that the organization is not
recorded as owning, is left out with a warning.

Kinds carried: `feature-attachment`, `item-file`, `item-tile-layer`,
`item-point-cloud`, `item-thumb`, `group-thumb`, `user-avatar`, `org-hero`,
`map-icon`.

## What is in, left out, and rebuilt

Every table of `schema.prisma` was decided on:

| Table | Decision |
| --- | --- |
| organization | Exported: name, slug, landing page, time zone, embed origins, onboarding, dismissed starters. Not exported: state, plan, region, external reference, invite time (they belong to the hosting install). |
| notification_template | Exported in `org.json`. |
| user | Exported (including removed people, so owners stay valid). No passwords exist to export. |
| user_capability_override | Exported with the user. |
| api_key | Names, prefix, scope and dates only. The key hash is never exported. Not imported. |
| group, group_member | Exported. |
| item | Exported, except items in the trash. Settings have credential-looking values removed. |
| item_share | Exported inside each item. |
| item_credential | **Never exported** (secret). |
| item_data_snapshot | Left out in 1.0 (revert points). |
| observation (features) | Current features of every layer, as GeoParquet. Edit history is left out. |
| feature_attachment | Exported with its file. |
| comment_thread, comment | Exported. |
| form_submission | Exported. |
| map_icon_upload | Exported with its file. |
| admin_audit_event | Exported as `audit.jsonl`. Not imported (the new install starts its own log). |
| org_ai_provider | **Never exported** (secret). |
| ago_oauth_connection | **Never exported** (secret and install-wide). |
| feature_oid, feature_oid_scope, featureserver_layer | Rebuilt on first use. |
| search_index_build, offline_package, osm_query_cache, area_of_interest | Rebuilt by the normal jobs or on demand. |
| storage_object, org_storage_usage, layer_storage_usage, storage_reservation, storage_upload_grant | Counted again as the import stores the files. |
| import_job, ago_import_job, analysis_job, script_run | Run histories. Left out. |
| notification, notification_preference, field_queue_manifest, print_render_token, feedback | Per person or per device, or short lived. Left out. |
| ai_usage_daily | Usage metering of the old install. Left out. |
| backup_*, housekeeping_*, system_setting, notification_type_default, backup_failure_notice | Install level. Not part of an organization. |
| org_export, org_provisioning, operator_request | Operational records of the hosting install. |

Items of other organizations are never exported, even when shared in. A public
item of another organization that these items name is listed by id in
`externalReferences`; the reference is kept as it is and the data is not.

## Versioning

`version` is `major.minor`. A reader accepts any minor of a major it knows and
**refuses a higher major** with a message that says so. A writer raises the
minor for added files or fields (older readers ignore them) and the major for
anything an older reader would misread.

## Importing

```
pnpm --filter portal-api operator org:import --archive acme.zip                 # report only
pnpm --filter portal-api operator org:import --archive acme.zip --apply         # write
```

Options: `--into-org <id>` (needed unless the install has exactly one
organization), `--json` (the report as JSON), `--work-dir <dir>` (scratch space
for stored files, about the size of the largest one).

Without `--apply` the command checks the archive and prints what it would do,
and writes nothing. It works on a single-org install, which is how a hosted
organization moves to a self-hosted install, and on a multi-org install.

What it does, in order:

1. Refuses a newer major version, checks the SHA-256 of every file and the
   shape of every JSON file. A damaged or cut-short archive stops here.
2. Builds the id map before writing. Item, group and person ids are kept where
   free and given a new id on a clash, and every reference (item settings,
   folder contents, shares, comments, thumbnails, stored-file keys) is rewritten
   with the map. Built-in starter items (basemaps, templates) the target already
   has are reused instead of copied.
3. People are matched by email within the target organization. A person with no
   match is created **disabled**, with their role and groups, until someone
   invites them. A username already used anywhere on the install is renamed with
   `.imported`.
4. The report lists what will be created, what clashes, what is skipped and why.
5. With `--apply`: stored files are uploaded under the target's own keys, one
   transaction writes people, groups, items, sharing, attachments, comments and
   form answers, then every layer's features are loaded with COPY, keeping each
   feature's id. Derived data (tiles, search, offline packages) is rebuilt by
   the normal jobs.
6. If anything fails after writing began, what the import created is removed
   again (items, groups, people, features, uploaded files). A failure leaves the
   install as it was.

Organization settings in the archive are applied only when the target has no
items yet. Secrets are never in an archive, so credentials, AI keys and
connections to other services are entered again after the import. Items in
the archive that name another organization's public item keep the reference.
