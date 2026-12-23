# Map books (operators)

PDF map books are made by a background worker that drives the same
Chromium sidecars the print renderer uses. This page is for whoever
runs the install. People who use the feature should read the help page
"Map books".

## Turn it off (or leave it on)

On by default. To turn map books off, set `PORTAL_MAP_BOOKS_ENABLED=0` on both `portal-api` and `portal-worker`:

| Variable | Meaning |
| --- | --- |
| `PORTAL_MAP_BOOKS_ENABLED` | Unset or empty leaves map books on. `0`, `false`, `no` or `off` hides the tool and makes every map book route answer 404. The worker also claims no jobs while it is off.

Map books need the Chromium service, the same one printing uses. The production and TrueNAS compose files include it. The development compose file (`infra/docker-compose.yml`) does not, so on a development install the tool shows but a book fails with a message that Chromium is not set up. To try it there, build `infra/chromium/Dockerfile`, run it with a `TOKEN` of 16 characters or more, and set `CHROMIUM_WS_ENDPOINTS` to `ws://localhost:3000?token=<that token>`. |
| `MAP_BOOK_MAX_PAGES` | Most pages in one book. Default 250. A whole number from 1 to 2000 is accepted; anything else falls back to 250. |
| `MAP_BOOK_WORK_DIR` | Where the worker writes a book while it is made. Default is the system temp folder. Needs room for the largest book you allow, which is about 0.4 MB a page over imagery. |
| `CHROMIUM_WS_ENDPOINTS` | The Chromium sidecars, as for printing. The worker needs this too, not only `portal-api`. |
| `PRINT_PREVIEW_BASE_URL` | The internal address of `portal-web` that Chromium opens. Same value as for printing. |

The shipped compose files set all of these on both services. On the NAS
install the worker gets Chromium from the boot environment.

## Chromium sessions

A book keeps one browser session open for the whole run, which can take
many minutes. The sidecars in the compose files allow a session to live
six hours (`TIMEOUT=21600000`). Do not lower it to a
few seconds: every book longer than that fails with
"frame got detached". Print renders end on their own limits and are not
affected.

## Checking a run

- As a guide, a test book of nine sheets (the cover, the overview and
  the map pages) took about 75 seconds and made a 29 MB PDF over
  imagery.
- A page that prints without map tiles is listed in the job's
  warnings as an incomplete page. If many pages are listed, check that
  the portal host can reach the tile server and that the basemap is not
  one of the blocked hosts.
- Failures are shown to the person as one plain sentence. The library
  text is in the `portal-worker` log, on the line that starts
  "Map book <id>".

## Basemaps

A book downloads every tile of every page, which the usage rules of
`tile.openstreetmap.org` and the Carto standard hosts do not allow. When a
map is on one of those, the book draws on another basemap and the dialog
says which. It picks, in order:

1. a basemap your organization hosts (a tile layer on this portal) whose
   coverage includes the center of the map,
2. the built-in Satellite (US only), when the map is in the US,
3. a hosted tile layer whose coverage is not known, or one whose owner
   confirmed the provider allows bulk downloads.

A hosted tile layer that is known not to cover the map is never used, and
only your own organization's basemaps are considered.

It never uses OpenStreetMap or Carto. If none of those exists (a map
outside the US with no basemap of your own), the book is refused with a
message saying so. Add a basemap your organization hosts, or one you may
download from.

## Limits that are not settings

- One book at a time for each organization.
- 200 MB of map data a page.
- 20,000 vertices in the lines or outlines sent for a strip or
  around-a-layer book. The dialog simplifies to fit.
- Finished books are kept 7 days, then expire and are removed by the map book worker.
