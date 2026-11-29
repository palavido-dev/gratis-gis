# Data export

An admin can take all of an organization's data with them in formats any
GIS tool opens, and anyone can do the same for the items they own. This is
the "just give me my data" exit; moving a whole org between GratisGIS
installs is a separate feature (#863).

## Using it

All routes are under `/api/org-exports` and need a signed-in user.

| Call                                                                          | What it does                                                                                                                                                              |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/org-exports` with `{ "scope": "org" \| "user", "formats": [...] }` | Queues an export. `org` needs an admin signed in to the portal (not an API key). Answers 202 with the job; a second request while one is running returns the running one. |
| `GET /api/org-exports`                                                        | Your exports, plus every org-wide export for an admin.                                                                                                                    |
| `GET /api/org-exports/:id`                                                    | One export with progress (`done` of `total` steps) and its state: `queued`, `building`, `ready`, `failed` or `expired`.                                                   |
| `POST /api/org-exports/:id/download-link`                                     | A link that works for 15 minutes. Ask again for a new one.                                                                                                                |
| `DELETE /api/org-exports/:id`                                                 | Removes a finished export and its stored zip.                                                                                                                             |

Formats: `geojson`, `shapefile`, `gdb` (File Geodatabase), `geopackage`,
`csv` (with WKT geometry). Pick any combination.

The organization is always the caller's own, never taken from the request.
Another org's export answers 404.

## What is in the zip

```
README.txt           what is here and the format notes below
manifest.json        every item: type, owner, sharing, tags, description, settings,
                     and for each layer where its files are and its feature count
export-report.json   counts, and anything left out with the reason
users.csv            (org export) people, no passwords or secrets
groups.csv           (org export)
group-members.csv    (org export)
layers/<format>/     one folder per chosen format
attachments/         <layer>/<feature id>/<file>, and attachments.csv linking each
                     file to its feature (feature_id matches global_id in the layers)
files/               uploaded files (PDF, images, rasters, point clouds) as they were
```

Layer notes:

- Every layer file has a `global_id` column, the feature's stable id.
- Coordinates are longitude and latitude (EPSG:4326).
- Lines and polygons are written as multi-part geometries so a layer holds
  one geometry type. Tables with no geometry are written without one (a
  `.dbf` for Shapefile).
- Dates keep the ISO text the portal stores. Multi-select values are joined
  with commas. True and false are 1 and 0 in the GDAL formats.
- Shapefile cuts column names to 10 characters and text to 254;
  `field-name-mapping.csv` lists each short name and the original.
- The File Geodatabase is one `export.gdb` holding every layer.
- A layer is exported as its current state. Edit history, items in the trash
  and stored credentials are not included. Item settings and link
  parameters whose name looks like a password, key or token show
  `[removed]`; this goes by the name, so look through item settings before
  sharing a zip.
- A point layer that mixes single and multi-point features cannot be written
  as Shapefile, GeoPackage or File Geodatabase. Those formats are skipped for
  that layer and say so in `export-report.json`; GeoJSON and CSV still hold it.

## How it runs

portal-worker claims the job (organizations take turns when many are
waiting), reads the org's items, and for each layer reads the features once
and writes every chosen format at the same time. The layer files go to a
scratch directory and are streamed into the zip, then attachments and
uploaded files are streamed from object storage straight into the zip.
Nothing holds the whole export in memory. The zip is uploaded as a multipart
object under `org-export/o/<orgId>/<uuid>`, and the scratch directory is
removed.

Settings:

- `ORG_EXPORT_WORK_DIR`: where the scratch files and the zip are written.
  Default is the system temp directory. Plan for roughly the size of the
  export, plus the zip.
- `ORG_EXPORT_RETENTION_DAYS`: how long a finished export stays (1 to 90,
  default 7). After that the worker deletes the stored zip and the export
  shows as `expired`.

If a worker dies mid-export the job is queued again after ten minutes
without progress and starts from nothing.

## Multi-tenant (`GRATIS_TENANCY=multi`)

Every query the export makes filters on the requesting org. A stored object
key found in an item's data is read only if it is of the kind that item
type keeps and does not name another org. A whole-org export is checked
for the admin role again when the worker starts it, and on every list, status,
download and delete request, so an admin who is demoted (or who arrives with
an API key) loses access to existing org-wide exports at once.

Export files are stored under `org-export/o/<orgId>/<uuid>`. Every storage
call for an export names the org as the owner, so the storage ownership check
applies, and `org-export` is an uncounted kind: exports never count against a
storage limit.

## Organization archive

Besides layer formats, `formats: ["archive"]` (with `scope: "org"`) asks for the organization archive: everything the organization owns in a documented, versioned format that GratisGIS can import again. It is built by the same job and delivered the same way. See [org-archive-format.md](./org-archive-format.md).
