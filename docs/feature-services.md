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
- `POST plan {copyJobId, after, limit}` says what the clean-up would do with one page of files (default 500, at most 1000) and removes nothing. It answers `nextCursor` while more pages remain.
- `POST clean-up {copyJobId, after, limit, staleIds, agreeOwnFileIds}` does one page, so a big layer finishes over several calls and carries on after a stop. It removes files an earlier copy of the same person uploaded to a feature that is gone. A **stale** file (an earlier copy's file on a feature that still exists) is removed only when its id is in `staleIds`, which the add-in sends from its own comparison with the source. A file a person added by hand to a feature that is gone is removed only when its id is in `agreeOwnFileIds`, after the person has seen it listed. An id that is not in this page for its kind is refused and nothing is removed. Photos named by a form are skipped, and running it again is safe.

The copy job must be the caller's own finished, guarded replace job that wrote the layer's current copy point. Clean-up removals are not counted as edits: a copy's replace is what made the files stale or orphaned, and a person's file on a feature that is gone leaves nothing a guard could protect.

`register` accepts an optional `sha256` (64 hex characters). The server reads the stored object itself (files are at most 25 MB), computes the hash, and refuses and removes the upload on a mismatch, so the column means "checked by the portal". A row from before has no hash, which means unknown, never a match.

#### Undo for a move's clean-up

A file the clean-up removes is not deleted at once. Its row moves to `feature_attachment_trash` (locked to the organization like every table with an org id) and the stored object stays for 7 days. Anyone who may change every row of the layer can:

- list the trash with `GET move-attachments/trash?after&limit`,
- download one trashed file with `GET move-attachments/trash/:fileId/download` (always as a download; written to the audit log as `layer.move_trash_download`), which is how a person's own file on a feature that is gone is recovered,
- put files back with `POST move-attachments/restore {ids}` (audited as `layer.move_trash_restore`). A file whose feature is gone is skipped. A file a person added by hand counts as an attachment edit again; one a copy uploaded does not.

After 7 days a nightly sweep (03:30 UTC) deletes the trash row and, when no other row names the key, the object. The orphan sweep and every other delete path count trash rows as still in use. The trash rows go with their item at once (deleting an item or its organization); the objects then follow the same path as any attachment of a deleted item. The clean-up answers `removedIds`. A file a form submission still names is not trashed: its row goes and the object stays, as before.
