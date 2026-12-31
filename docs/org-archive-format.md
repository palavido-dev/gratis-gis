# Organization archive format

Format `gratisgis-org-archive`, version **1.0**. This is the file an
organization takes with it: one zip holding everything the organization
owns, in plain files, with a checksum for each. It backs the "no lock-in"
promise, and it is how an organization moves between GratisGIS installs.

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
recorded as owning, is left out with a warning. On an install that serves many
organizations, a key in the older layout goes in only when the storage ledger records it
under this organization. A key with no ledger row is left out, even before the ledger's
first fill, because an archive reads keys from any text in an item and must not take
another organization's file that way.

Kinds carried: `feature-attachment`, `item-file`, `item-tile-layer`,
`item-point-cloud`, `item-thumb`, `group-thumb`, `user-avatar`, `org-hero`,
`map-icon`.

## What is in, left out, and rebuilt

Every table of `schema.prisma` was decided on:

| Table | Decision |
| --- | --- |
| organization | Exported: name, slug, landing page, time zone, embed origins, onboarding, dismissed starters. Not exported: the Allow search indexing setting (an imported organization starts with it off; turn it back on), state, plan, region, external reference, invite time (they belong to the hosting install). |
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
| provider_token, provider_check_secret | **Never exported** (secret). Rebuilt when people sign in again. |
| provider_secret_expiry | Left out. The admin enters the end date of each client secret again. |
| provider_saml_pin, provider_saml_sign_out | Left out. The SAML sign-in methods are added again on the new install. |
| feature_oid, feature_oid_scope, featureserver_layer | Rebuilt on first use. |
| feature_search_field, feature_search | Rebuilt by Build search indexes. |
| route_fill_job, search_index_build, offline_package, offline_request, osm_query_cache, area_of_interest | Rebuilt by the normal jobs or on demand. |
| storage_object, org_storage_usage, layer_storage_usage, storage_reservation, storage_upload_grant | Counted again as the import stores the files. |
| import_job, ago_import_job, analysis_job, script_run | Run histories. Left out. |
| notification, notification_preference, field_queue_manifest, print_render_token, realtime_ticket, feedback | Per person or per device, or short lived. Left out. |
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
for stored files, about the size of the largest one), `--again` (import an archive
that this organization already took in; without it that is refused), `--resume` (with
`--apply`, also remove what a killed import of a different archive left in this
organization).

Cleaning up a partial run (a failed import, a rerun after a kill, or `--resume`)
deletes the people, groups, items, features and files that run created, and
only those. That includes the people it created from the archive, who are
disabled until invited. If someone has since been invited, signed in or been
given work, check before you rerun the command.

Without `--apply` the command checks the archive and prints what it would do,
and writes nothing. It works on any install.

What it does, in order:

1. Refuses a newer major version, checks the SHA-256 of every file and the
   shape of every JSON file. A damaged or cut-short archive stops here. Then every
   item's data goes through the checks that run when a person saves an item
   (references that are not plain ids, unsafe URLs and colours, storage key
   prefixes, form and template limits, PostGIS hosts). The checksums in an archive
   can be recomputed by whoever wrote it, so item data in it is as untrusted as
   data in a request. An item that fails is a reason to refuse the archive, in the
   dry run too, and nothing is written.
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
7. A journal row (`org_import`) is written before anything else and names every
   id, layer scope and stored file the run has created, and nothing else. It
   starts empty. People, groups, items and map icons are added in the same
   transaction that creates them, a layer's scope just before its features are
   copied, and each stored file (`org_import_key`) as it goes up, thumbnails and
   avatars included. A killed run therefore never lists a row it did not make, so
   cleaning it up cannot remove another import's rows that hold the same ids. It
   is marked complete at the end. If the process is killed, the row stays `running` and its heartbeat
   stops. Running the same command again removes what the killed run left and
   imports once, so a rerun never makes a second copy. It starts over; it does
   not pick up in the middle of a layer. A run whose heartbeat is under five
   minutes old is taken to be alive and the command refuses. A finished import
   of the same archive into the same organization is refused unless `--again`.
   A kill can leave at most the one file that was going up at that moment. A killed import of a
   different archive is not removed by this run. The dry run and the report name
   it, and `--apply --resume` removes it.

Two things are set by the importer, never taken from the archive:

- **Scripts.** A script's record of who last edited its code is dropped. The
  scheduler runs code on a timer only when that record names the script's owner,
  so an imported script waits for its owner to open and save it. Without this, an
  archive could schedule code that runs with the key of an existing member who
  was matched by email.
- **Stored files.** A storage key in item data that the import did not upload is
  cleared and reported as a warning, so an item never points at a file it was
  not given.

Organization settings in the archive are applied only when the target has no
items yet. Secrets are never in an archive, so credentials, AI keys and
connections to other services are entered again after the import. Items in
the archive that name another organization's public item keep the reference.
