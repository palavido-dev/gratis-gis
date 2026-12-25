# Feature services

A `data_layer` item holds vector data: points, lines, polygons,
mixed: that can be consumed as a layer source in web maps, as the
target of a form's submissions, or as the body of a dashboard panel.

## Today: inline GeoJSON

v1 stores the feature collection inline in `item.data` as a typed
`DataLayerData` (see `packages/shared-types/src/feature-service.ts`).
That keeps the moving parts to a minimum: one Postgres row per
feature service, one API surface (`GET /api/items/:id/geojson`), one
client-side editor.

Practical cap: ~25 MB uploaded, a few megabytes of parsed JSON in
dataJson. For anything bigger, hold off until the PostGIS path ships.

## Ingest

Users populate a feature service by opening its detail page and using
the **Replace data** panel. Two entry points:

- **Upload file** (default). Drag-drop or file picker. Supported
  formats, all parsed client-side:
  - GeoJSON (`.geojson`, `.json`)
  - KML (`.kml`)
  - KMZ (`.kmz`)
  - Shapefile delivered as a `.zip` containing `.shp`, `.dbf`, `.prj`,
    and optionally `.cpg`/`.shx`. Multi-layer zips are flattened into
    one feature collection.
- **Paste GeoJSON**. For small datasets or clipboard workflows.

After parsing, a staged preview shows the detected format, feature
count, and derived fields with types. Nothing is persisted until the
user clicks **Save replacement**.

Dependencies: `@tmcw/togeojson` for KML; KMZ and zipped shapefiles
round-trip through the server's GDAL pipeline at
`POST /api/ingest/to-geojson` (the same /vsizip/-backed reader that
powers `.gdb` ingest below). The KML path is dynamically imported
so the default bundle stays small for users who never open the
ingest flow; the KMZ / shapefile path adds no client-side parser
weight at all.

### File Geodatabase (.gdb)

Robust `.gdb` parsers live inside GDAL; there is no production-grade
JS equivalent. The create-item wizard and the v3 data layer **Import
features** control stage the archive with **server-side GDAL** at
`POST /api/ingest/stage` (OpenFileGDB / FileGDB allowlisted), then
import each chosen source layer via
`POST /api/items/:id/layers/:layerId/import-jobs` with `stagingId` +
`sourceLayerName`. Staging parks the bytes under `/tmp/gg-staging/`
(1h TTL) so a multi-layer `.gdb.zip` only travels the wire once.
`gdal-async` (Node bindings, prebuilt binaries; no system GDAL in
dev) reads the upload via `/vsizip/` when the path ends in `.zip`.

**Keeping the source's own ids.** An import job may carry `idColumn`
(for a geodatabase, `GlobalID`). Each row's value, with braces and
capitals removed, becomes the feature id, so a later copy of the same
file gives the same ids and attachments stay on their features. A row
with no usable id, a column that is not in the file, or an id used
twice fails the whole job with a message naming the row or column, and
nothing is written. A replace keeps ids but not history: it deletes the
layer's whole change history, and an id that leaves the file is deleted
once and keeps its attachments, which are there again if the id comes
back. Set `replaceOnlyIfUnedited: true` on a replace to refuse when the
portal copy was edited after the last copy; the error says how many
edits, by whom and when. The server checks this when the replace starts
and again under the layer lock when it commits, so an edit made while
the copy runs is not lost.

What counts as an edit: any change to a feature, and any attachment a
person adds or removes. The layer keeps a count of attachment changes
(`attachmentEdits`), counted in the same transaction as the file row (a delete of all files is counted before the first file goes), kept by the server on every item save, and a replace records where it left the layer (its
version, the time, that count and the job that made it) in the same
transaction as the copy itself, so a copy always has that record. The
count is also checked again under the layer lock at commit, so a file
added while a long copy runs is not lost. A layer copied before this
existed holds features but no record, and a guarded replace says the
portal cannot tell whether anyone has edited it; replace without the
guard only when you are sure. Files that a copy job uploads as part of
the copy are not edits. The upload names the job with `copyJobId`, and
the server accepts that only from the caller who ran that job, once it
has succeeded, and only while it is the job that wrote the layer's
current copy point. The same id on `DELETE` lets the copy remove a file
it uploaded; a person removing that file is an edit like any other. Row numbers in an import error are rows of
the file, not of a batch.

**Upgrading.** Upgrade every portal instance before using `idColumn`.
A worker from before this change does not know the column, would claim
the job, and would quietly make new ids. A move to GratisGIS compares
ids afterwards, so such an import cannot pass its verification.

Legacy v1/v2 items can still flatten through
`POST /api/items/:id/ingest`. Prefer the stage + per-layer path for
v3. Browser helpers that only return GeoJSON (`spatial-import`)
refuse `.gdb` with a pointer at Import features / the wizard rather
than claiming GDAL is unwired.

The same GDAL path accepts other OGR-readable formats (GeoPackage,
shapefile, KML, …) from the wizard. Client-side GeoJSON / KML still
parse in-browser; KMZ and shapefile zips also use `to-geojson` where
callers need a FeatureCollection without staging.

### GeoParquet (import and export)

GeoParquet works in both directions and rides a different engine:
the bundled gdal-async prebuild ships without the Parquet driver, so
`.parquet` / `.geoparquet` files go through DuckDB's spatial
extension instead (`apps/portal-api/src/ingest/parquet-reader.ts`).
Import accepts GeoParquet with a declared CRS (reprojected to WGS84
on the way in) and plain Parquet that carries a conventionally named
WKB geometry column; probe, wizard, and async import job all handle
the format like any other upload.

Export is the reverse path: `GET
/api/items/:id/layers/:layerId/geoparquet` writes a v3 data_layer
sublayer to a GeoParquet file (typed columns from the layer schema,
geometry column, `geo` file metadata) and streams it back as a
download. Unlike the CSV export it walks the whole layer via the
engine's keyset iterator, so there is no row cap.

Both attachment-download endpoints (`/csv` and `/geoparquet`)
enforce the sharing model's `download` permission tier: a view-only
share gets a 403, and the item page hides the export menu for those
callers. `/geojson` stays read-gated on purpose; it is the map
renderer's overlay source, not a download.

## Storage roadmap

1. **v1 (here now):** inline GeoJSON in `item.data`. Works for demos,
   reference datasets, and anything in the low-megabytes range.
2. **v2:** persist data in a real PostGIS table per feature service.
   - `item.data` holds only the metadata (field schema, table name,
     bbox, feature count).
   - `GET /api/items/:id/geojson` streams from PostGIS on demand,
     optionally with spatial + attribute query params.
   - `pg_tileserv` (already in the stack) serves vector tiles for the
     map renderer.
   - Background ingest job handles heavy uploads asynchronously.
3. **v3:** versioning, editing, submissions routing from the field
   app. Each feature edit appends to a history table; undo and
   per-field change tracking come for free.

## API

Current:

```
GET    /api/items/:id           envelope (metadata + data)
GET    /api/items/:id/geojson   GeoJSON FeatureCollection only
PATCH  /api/items/:id           replace or partial update of `data`
```

When the PostGIS path ships, `/geojson` gains `?bbox`, `?where`, and
`?limit` params. `PATCH` with a full-collection body becomes one of
several ingest verbs (`POST /:id/features` for append,
`DELETE /:id/features/:fid` for single-feature delete, and so on).

### Move state

`GET` and `POST /api/items/:id/layers/:layerId/move-state` keep where a layer stands in a move to GratisGIS (the
ArcGIS Pro add-in): `copying`, `copied`, `verified`, `switched`, `switchedBack`, `abandoned`, each step with who and
when. A layer starts with no state and can only begin by copying. A step may not skip ahead, and a layer in `copying`
(a copy that stopped part way) is reported as `incomplete`, so it is not offered as already moved. A refused step
answers 409 with the reason. Changing the state needs the same right as a replace import (change every row of the
layer). A settings save never changes it, and the archive importer drops it.

- **Evidence.** `copied` is accepted only when the layer's copy point names a succeeded copy job that started after the
  latest `copying` step. `copied`, `verified` and `switched` each record the copy job, the layer's `syncVersion` and its
  `attachmentEdits`. `verified` is refused when any of those changed since `copied`, and `switched` when any changed
  since `verified`, so a verified label cannot outlive the data it described. `verified` also carries the client's
  summary (`rowsCompared`, `rowsDiffering`, `hashSpec`) and is refused when any row differs. The add-in remains the
  judge of the row hashes.
- **Row count and spec.** `verified` is refused unless `rowsCompared` equals the server's own count of live rows in the layer and `hashSpec` is the spec this portal checks ("2"), so a comparison of nothing cannot pass.
- **Run id.** The `copying` step answers with a `runId`. Every later step, and the attachment calls of the run, must send it. Resuming your own copy keeps it; an explicit `takeOver` (another person, or the same person on another computer) starts a new run, and the old computer's steps are refused.
- **Races and retries.** Every step sends `from`, the state the client last saw. A mismatch is a 409 naming the current
  state and who set it. The same person repeating a step from the same state gets the answer back and nothing is
  added. Continuing another person's `copying` that was active in the last hour needs `takeOver: true`, which the
  history records (as `tookOver`, with no name; the step before it says who).
- **Abandoned.** `abandoned` is reachable from copying, copied and verified. It keeps the history, counts as not moved,
  and allows starting again.
- **Names.** People who cannot change the whole layer see the steps without who made them.

### Row hashes

`GET /api/items/:id/layers/:layerId/row-hashes` returns a short fingerprint of every live row, so a copy of a layer
made somewhere else (the ArcGIS Pro add-in's "Move to GratisGIS") can be compared with what the portal holds without
downloading the rows. Each row gets `attr`, the SHA-256 of its attribute values, and `geom`, the SHA-256 of its shape
snapped to the grid of the file it was imported from (or one of the words `none`, `null`, `refused`). A row whose value
cannot be written in its declared kind gets `attr: "unfit"` and never matches.

- The caller must be able to read the whole layer. A share limited to an area or to the caller's own rows is refused.
- `limit` (default 2000, at most 5000) and `after` (the last id of the previous page) page by feature id. A page also stops after about 32 MB of shapes and hands back `nextCursor`, so it can hold fewer rows than `limit`; one shape larger than that still comes through alone. `limit=0`
  returns the field list alone. Send the `asOf` the first page answered with on every later page, and stop if
  `syncVersion` changes.
- `xmin`, `ymin` and `resolution` give the export grid and are needed for a layer with shapes.
- `kinds=name:kind,...` asks for a field to be hashed as a kind the portal type allows (for example a text field as
  `guid`, a date as `offsetdatetime`). Without it a field is hashed as text, a double (a whole number when the layer says
  so), or a date only (a date and time when the layer says so). Yes/no and multi select fields are listed with no kind
  and cannot be hashed.
- The portal's own columns (`gps_accuracy_m`, `gps_below_requirement`, `submitted_by`, `submitted_at`, fields starting
  with `_`, `Shape_Length`, `Shape_Area`) are left out.

The byte layout is the row hash spec; the shared test cases are in `packages/shared-types/fixtures/row-hash-v2.json`.

### Row shapes

`GET /api/items/:id/layers/:layerId/row-shapes?ids=<id>,<id>` gives the shapes of up to 100 named rows, for the shape check of a
move (the rows whose shape hashes differ, which the add-in then compares vertex by vertex). Read only. The caller needs the same
access as for the row hashes: the whole layer, so a share limited to an area or to the caller's own rows is refused.

- The shapes are not simplified. Coordinates are written to 15 decimal places, in WGS84 (`coordinateSystem: "EPSG:4326"`, `decimals: 15`,
  `simplified: false`), which is within 6e-11 m of the stored value but not always bit for bit. A caller that gets anything else treats the
  shape as not comparable.
- The answer is bounded. A shape larger than 8 MiB (two dimensional binary form) is `tooLarge: true` with `geometry: null`, and the caller
  treats the row as not comparable. Shapes are sent in id order until a call holds 8 MiB; the rest are `notSent: true` with
  `geometry: null`, and the caller asks for them again in a smaller call. The first shape that fits is always sent. For both, `hasShape` is true.
- A full call is heavy, so at most two run at once on a server and one per person. A call over that is answered `429` with `Retry-After`; the caller waits and tries again.
- A row that is not live is `found: false`. A stored shape with Z or M values is given in two dimensions with `hasZ` or `hasM` true,
  so the caller can refuse it instead of comparing without them.
- `asOf` (an RFC 3339 time) reads the layer as it was then; the default is now. `syncVersion` is the layer's version.

## Vector tiles

Hosted (v3) layers are drawn from Mapbox Vector Tiles. Owners can tune
each layer's tiles (fields carried, zoom range, feature cap, browser
cache age), and every tile route has a TileJSON document next to it.
See [vector-tiles.md](vector-tiles.md).

## Web map integration

Web-map layers choose a `feature-service` source and reference an
item id. At render time the canvas passes the `/geojson` URL straight
to MapLibre's geojson source, so authorization passes through the
normal portal proxy and nothing new is invented.

### Move attachments (the files side of a move to GratisGIS)

Routes under `items/:id/layers/:layerId/move-attachments`, all needing the right a replace import needs (change every row of the layer):

- `GET ?after&limit` is the ledger: every file on the layer a page at a time (feature id, name, size, `sha256`, which copy job uploaded it). The add-in plans its uploads from it, so a re-run uploads only what is missing.
- `POST plan {runId, copyJobId, until, after, limit}` says what the clean-up would do with one page of files (default 500, at most 1000) and removes nothing. It answers `nextCursor` while more pages remain.
- `POST clean-up {runId, copyJobId, until, after, limit, staleIds, agreeOwnFileIds}` does one page, so a big layer finishes over several calls and carries on after a stop. It removes files an earlier copy of the same person uploaded to a feature that is gone. A **stale** file (an earlier copy's file on a feature that still exists) is removed only when its id is in `staleIds`, which the add-in sends from its own comparison with the source. A file a person added by hand to a feature that is gone is removed only when its id is in `agreeOwnFileIds`, after the person has seen it listed. An id that is not in this page for its kind is refused and nothing is removed. Photos named by a form are skipped, and running it again is safe.

The plan and the clean-up run only while the layer is `copying` under the `runId` the add-in's copying step made (the one in the move state); any other run id, or any other state, is refused. They only ever treat files of the **move in progress** as the copy's own: its copy jobs are the ones the move history names since the last start from nothing, abandoned or switched back, plus the job in the call. Files an earlier move uploaded (one that was switched and switched back) are never stale and are never removed as the copy's own orphans; a gone feature's file from them is listed with a person's own and goes only with their agreement. The pages cover the files that existed when the first page was read: the first answer carries `until`, and the add-in sends it back on every later page, so a file added meanwhile can neither shift a page nor be removed unseen. The cut-off is the database's own clock, and a value in the future is refused. Right before a clean-up removes anything it locks the item and checks the move state, run id and copy job again, so a switch, an abandon or a new run at that moment loses nothing. Every removal of a page runs inside that locked transaction, so a lock that is lost or a time limit that runs out rolls the whole page back and removes nothing.

The copy job must be the caller's own finished, guarded replace job that wrote the layer's current copy point. Clean-up removals are not counted as edits: a copy's replace is what made the files stale or orphaned, and a person's file on a feature that is gone leaves nothing a guard could protect.

`register` accepts an optional `sha256` (64 hex characters), and **requires** it on a file that is part of a copy (a `copyJobId`). The server reads the stored object itself (files are at most 25 MB), computes the hash, and refuses and removes the upload on a mismatch, so the column means "checked by the portal". A row from before has no hash, which means unknown, never a match.

#### Undo for a move's clean-up

A file the clean-up removes is not deleted at once. Its row moves to `feature_attachment_trash` (locked to the organization like every table with an org id) and the stored object stays for 7 days. Anyone who may change every row of the layer can:

- list the trash with `GET move-attachments/trash?after&limit`,
- download one trashed file with `GET move-attachments/trash/:fileId/download` (always as a download; written to the audit log as `layer.move_trash_download`), which is how a person's own file on a feature that is gone is recovered,
- re-read the stored files with `POST move-attachments/verify {after?, limit?}` (read only; audited as `layer.move_verify_files`). The ledger holds the hash recorded at upload, read from the database; this reads each stored object and hashes it now, and answers per file `ok`, `mismatch`, `size-differs`, `missing`, `unreadable`, `no-recorded-hash` or `too-big` (only above the upload limit) with the time it was read. A call reads at most 100 MB, starts no new file after 60 seconds, and gives up on a file that shows no progress for 30 seconds. The last page answers `complete: true` with the layer's file count at that moment. One person runs one call at a time and two run at once per server; another gets 503, and a caller that disconnects stops the read,
- put files back with `POST move-attachments/restore {ids}` (audited as `layer.move_trash_restore`). A file whose feature is gone is skipped. A file a person added by hand counts as an attachment edit again; one a copy uploaded does not.

After 7 days a nightly sweep (03:30 UTC) deletes the trash row and, when no other row names the key, the object. The orphan sweep and every other delete path count trash rows as still in use. The trash rows go with their item at once (deleting an item or its organization); the objects then follow the same path as any attachment of a deleted item. The clean-up answers `removedIds`. A file a form submission still names is not trashed: its row goes and the object stays, as before.

### Sharing while a layer is being moved

A layer whose move state is `copying`, `copied`, `verified` or `abandoned` may be incomplete (an abandoned copy can be partial), so it stays private to the person moving it. Two layers of protection:

- **Where access is decided.** The permission check every layer read, edit, download and collector path goes through refuses everyone but the layer's owner and the admins of its organization, however they would get there: a share, a group, a map, a collection, a link, or access that existed before the move began. It reads the state already loaded with the item, so an ordinary layer costs no extra query.
- **Clear refusals.** Sharing the item, widening its access (create or update), sharing or publishing a map, app or collection that refers to it, and adding it to one that others can open all answer 409 with the reason. Changing the owner is refused too: switch the move, or release it, first.

`switched` and `switched back` lift the rule. Releasing an abandoned copy on purpose (an audited step with a confirmation that rows may be missing) comes with the move state route.

**Starting a move.** A copy starts (also again after an abandoned one) only on a layer nobody else can reach: it is private, it has no share, and no shared item mentions it, directly or through another item that mentions it (a shared collection that points at a private map holding the layer). The check runs in the same transaction, under the same row lock, that writes the `copying` state, and answers 409 when the layer is open to others. This matters most for the anonymous paths (public pages, OGC, WMS, WMTS, STAC, open data, the anonymous FeatureServer, the public proxy): they decide on public access alone and never ask the shared access check, so this refusal is their only protection. A test lists every source file that decides on public access and fails when a new one appears, so a new public path is reviewed against this rule.

**Making the layer public in the same moment.** An update that widens a layer's access is checked again against the stored state under the item row lock, so a "make public" that was read before a copy started cannot commit on a layer in `copying`. The reference check stops looking after 500 items on the first hop and matches the layer id as text anywhere in other items, so it refuses a little more than strictly needed. A warning is logged after boot and then daily, listing any data layer with an open move whose access is not private, in case a path was missed.

**Releasing an abandoned copy.** `POST /api/items/:id/layers/:layerId/move-state/release` with `{ "confirm": true }` clears the state of an abandoned copy, which lifts the guard. It needs the same right as the move, only works on an abandoned copy, and is written to the audit log as `layer.move_release`. A copy can be started again afterwards. A form's Submissions table fallback for collectors also refuses a layer in an open move.
