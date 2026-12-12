---
id: items-tile-layer
title: Tile layer
seoTitle: "Tile layers: serve PMTiles, GeoTIFF and COG files"
summary: An item that wraps a pre-rendered tile container (PMTiles) or a raw raster (GeoTIFF / COG / JP2), served by range request.
category: items/data
order: 120
complexity: intermediate
tags:
  - tile-layer
  - item-type
  - tiles
  - pmtiles
  - cog
  - raster
related:
  - items-basemap
  - items-data-layer
---

A **tile layer** is an item that wraps either a pre-rendered tile
container or a raw raster. Use for basemaps backed by your own
cache, big raster overlays that would be too heavy to render from
features on the fly, vector tiles from a curated dataset, or
georeferenced imagery (aerial photos, scanned maps, elevation
models).

## At-rest formats: PMTiles + COG

The portal stores tile-layer bytes in one of two formats:

- **PMTiles** is the steady-state serving format for every tile
 layer. CC0 spec, single file with an embedded directory,
 range-readable over HTTP. MinIO serves it directly with no
 per-tile compute; MapLibre's pmtiles protocol plugin reads it
 from the browser.

- **COG (Cloud-Optimized GeoTIFF)** is the bridge format for
 raster uploads. Same shape (single file, range-served), read
 by MapLibre's cog-protocol plugin. Items live in COG state
 until a background worker bakes a PMTiles raster pyramid;
 then they flip to PMTiles automatically and the COG stays
 as the archival source.

## Accepted upload formats

Pre-tiled containers (immediate PMTiles serving):

- **`.pmtiles`**: pass-through, no conversion.
- **`.mbtiles`**: converted to PMTiles via the `pmtiles` CLI on
 upload. The SQLite directory is read once and re-packed.
- **`.zip` of an XYZ tile directory** (`{z}/{x}/{y}.{ext}`).
 Unzipped, then `pmtiles convert <dir>` walks the structure
 and packs the archive.

Raw raster (immediate COG serving, then PMTiles in the background):

- **`.tif` / `.tiff` / `.geotiff`**: GDAL's `gdalwarp -t_srs
 EPSG:3857 -of COG` reprojects (if needed) and normalizes to a
 valid COG. Lossless DEFLATE compression by default.
- **`.cog`**: same path as a regular GeoTIFF; the `.cog`
 extension is a hint, not a contract, so the converter still
 normalizes the output to a guaranteed-valid COG.
- **`.jp2`**: GDAL reads JPEG 2000 via the OpenJPEG driver and
 emits the same COG output.

The portal records the original format and filename on the item
so you can see what you uploaded vs. what's stored.

## The COG-then-PMTiles bridge

When you upload a raw raster, the item is map-renderable within
seconds:

1. **Upload + COG conversion** (synchronous, seconds to minutes).
 GDAL normalizes to a COG and stores it in MinIO. The item's
 `processingState` is set to `cog-ready` and the map starts
 rendering immediately via the cog-protocol plugin.
2. **Background pyramid build** (asynchronous, minutes to
 hours). The portal-worker container picks up the item, runs
 `gdal2tiles.py` to produce a tile pyramid, packs it into
 PMTiles, and uploads. State flips to `pmtiles-ready` and the
 item's served format silently switches to PMTiles. The COG
 stays in MinIO as the archival source.
3. **On failure**, the item flips to `tiling-failed` with the
 error message surfaced on the detail page. The COG continues
 to serve. Click **Retry pyramid build** to re-queue the job.

You can see the current state on the tile layer's detail page;
a status block above the metadata card shows queued / building /
ready / failed with timestamps.

## Combining several images into one mosaic

Aerial imagery usually arrives as a grid of tiles. Pick several
raster files at once in the upload dialog (or use **Add more
images** on an existing imagery layer) and the portal combines
them server-side into one seamless mosaic, then feeds it through
the same COG-then-PMTiles bridge as a single upload. Where images
overlap, the one added last wins. The source images are kept, so
coverage can grow later without re-uploading what's already
there: adding images re-composes over the full set.

Before anything uploads, the portal estimates the build time from
the batch size and refuses a batch that cannot finish inside the
server's job window (the operator can tune the `MOSAIC_*`
settings). Mosaicking applies to plain imagery formats only; tile
packages (`.pmtiles` / `.mbtiles` / `.zip`) upload one at a time.

## TPK / TPKX / ECW / MrSID

Esri's TPK and TPKX bundles aren't accepted at upload today. They
wrap PNG/JPG tiles in a custom index format that needs its own
extraction pipeline. Documented as future scope.

ECW and MrSID aren't accepted either: their decode SDKs are
proprietary and the licenses aren't AGPL-compatible. Convert to
GeoTIFF locally with a GDAL build that includes the vendor SDK,
then upload the `.tif`. The error message in the uploader
includes the conversion recipe.

## Raster vs. vector content

PMTiles can store either; the portal reads the file header at
upload to determine which kind you have. Raster tile layers
become raster MapLibre sources; vector tile layers become vector
sources and can be styled like any other vector data.

COG items are always raster.

## Pre-upload space check

When you pick a file, the portal first asks the api how much
working space the upload + conversion pipeline needs (typically
2.5x the file size for raw rasters, 1.5x for pre-tiled inputs).
If the host doesn't have headroom, the uploader refuses up front
with a user-readable message naming the required and available
sizes. Beats discovering ENOSPC after gigabytes of bytes have
already transferred.

## Very large files

Tile files go up in resumable parts. If your connection drops or you
close the tab, choose the same file again on the same tile layer and
the upload continues from the parts that already arrived. A file of
any size works with any storage, because no single request carries
more than a small part of it.

The largest file a server accepts is 8 GB unless the administrator
raises it with the `PORTAL_TILE_LAYER_MAX_GB` setting. A `.pmtiles`
file is stored as it is, with no conversion step, so it needs room
for the file itself plus a margin (10 percent, at least 2 GB), not
working space. The server checks this before the upload starts. Other
formats still need the working space described above. An upload left
unfinished for two days is removed automatically.

## Importing a file that is already on the server

For an archive too large to be worth sending through a browser (a
worldwide basemap is around 80 GB), copy it onto the server and import
it from there.

1. An administrator picks a folder on the server, mounts it read-only
   into the portal-api container, and sets `PORTAL_TILE_IMPORT_DIR` to
   where it appears inside the container. Restart the portal.
2. Copy the tile file into that folder.
3. Open **Admin > Import a big tile file**, pick the file, and choose
   **Import as new layer**, or **Replace a layer** to put the new file
   under an existing tile layer so maps that use it keep working.

The portal copies the file into its storage in parts and shows a
progress bar, then reads it like any other tile file. The original in
the folder is never changed or removed. Storage needs room for the
file itself, so for an 80 GB archive plan on about 160 GB free while
both copies exist. The page only reads that one folder: it does not
browse the server, and links inside the folder are ignored.

If tile storage sits on a different disk than the portal's own (a NAS
dataset, for example), the free-space check can be pointed at it with
`PORTAL_TILE_STORE_DISK` (a folder on that disk, or `off`).

## Downloading street map data from the portal

You do not have to fetch a big archive yourself. On the same page,
**Admin > Import a big tile file**, the **Get street map data from the
internet** section lets you pick an area and have the server download
just that part of a worldwide street map (the Protomaps build of
OpenStreetMap data) into the import folder.

1. Mount the import folder **writable** into the portal-api container
   (drop the `:ro`), so the portal can save the file there.
2. Open the section, then drag a rectangle on the map, or choose **Pick
   a country or state** and use its outline. Choose how much detail you
   need: streets (zoom 14) is the usual choice, and building detail
   (zoom 15) is several times larger.
3. Press **Check size**. The portal asks the source for the exact size
   without downloading anything, and says no if the area is bigger than
   the tile file limit or the folder's disk does not have room. If you
   leave **Import it as a new tile layer** ticked, it also checks that
   storage has room for the import.
4. Press **Download**. A bar shows progress. Cancel any time; a
   cancelled or interrupted download is removed and starts over, but it
   only fetches the parts of the map you chose, so starting again is
   quick.

When it finishes the file sits in the import folder and, if you ticked
the box, the import starts by itself. The map data is from
OpenStreetMap contributors and Protomaps: keep the attribution
"(c) OpenStreetMap contributors, (c) Protomaps" on maps that use it.
By default it comes from the newest daily Protomaps build. To read from
your own copy instead, set `PORTAL_BASEMAP_PMTILES_URL`. This page needs
the server to reach the source over the internet.

## Replacing a layer's file

Uploading a new file onto an existing tile layer, or choosing **Replace
a layer** on the import page, swaps the file and keeps the layer's
address, so maps and styles that use it keep working. The previous file
is removed from storage once nothing else uses it.

## Using a tile layer as a basemap

The detail page surfaces a **Use as basemap** action that
pre-fills a new basemap item with `kind: tile-url` and the
tile layer's internal URL:

- PMTiles items: `pmtiles://<api-base>/api/portal/tile-layer/<id>/file`
- COG items: `cog://<api-base>/api/portal/tile-layer/<id>/file`

Both protocols are wired into the portal's MapLibre setup;
basemap rendering picks the right one based on the URL prefix.

## What's stored on the item

- **storageKey / storageUrl** of the currently-served file (the
 PMTiles when `format` is `pmtiles`, the COG when `format` is
 `cog`).
- **cogStorageKey / cogStorageUrl / cogSizeBytes** for raster
 uploads. Stays populated even after pyramid build so you can
 re-tile later without re-upload.
- **pmtilesStorageKey / pmtilesStorageUrl / pmtilesSizeBytes**
 once the pyramid job lands.
- **processingState** (cog-ready / tiling / pmtiles-ready /
 tiling-failed) and related timestamps + error message.
- **format** (`pmtiles` or `cog`), **kind** (`raster` or
 `vector`), **bbox**, min/max zoom, suggested center.
- **tileType** (mvt / png / jpg / webp / avif) for PMTiles
 items; `png` for COG items.
- **attribution** string from the file header, when set.

## Notes

- **No re-tile on data change.** PMTiles archives are pre-
 rendered; updating the source means re-uploading. Raster
 items can be re-uploaded; the cog → pmtiles bridge runs
 again on the new bytes.
- **Bounds enforce themselves.** Tiles outside the bounding box
 in the file header simply don't exist; MapLibre stops asking
 for them.
- **Both files retained.** A raster item that's completed its
 pyramid build keeps both the COG (archival source) and the
 PMTiles (served bytes). Disk cost is ~2x the original
 upload; both are useful, so we don't auto-delete.
