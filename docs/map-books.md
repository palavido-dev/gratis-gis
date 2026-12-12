# Map books (operators)

PDF map books are made by a background worker that drives the same
Chromium sidecars the print renderer uses. This page is for whoever
runs the install. People who use the feature should read the help page
"Map books".

## Switch it on

Off by default. Set this on both `portal-api` and `portal-worker`:

| Variable | Meaning |
| --- | --- |
| `PORTAL_MAP_BOOKS_ENABLED` | `1`, `true`, `yes` or `on` shows the tool and answers the `/api/map-books` routes. Anything else, or unset, hides it and makes every map book route answer 404. The worker also claims no jobs while it is off. |
| `MAP_BOOK_MAX_PAGES` | Most pages in one book. Default 250. A whole number from 1 to 2000 is accepted; anything else falls back to 250. |
| `MAP_BOOK_WORK_DIR` | Where the worker writes a book while it is made. Default is the system temp folder. Needs room for the largest book you allow, which is several MB a page over imagery. |
| `CHROMIUM_WS_ENDPOINTS` | The Chromium sidecars, as for printing. The worker needs this too, not only `portal-api`. |
| `PRINT_PREVIEW_BASE_URL` | The internal address of `portal-web` that Chromium opens. Same value as for printing. |

The shipped compose files set all of these on both services. On the NAS
install the worker gets Chromium from the boot environment.

## Chromium sessions

A book keeps one browser session open for the whole run, which can take
many minutes. The sidecars in the compose files allow a session to live
six hours (`TIMEOUT=21600000`). Do not lower it to the browserless
default of 30 seconds: every book longer than that fails with
"frame got detached". Print renders end on their own limits and are not
affected.

## Checking a run

- As a guide, a test book of nine map pages took about 75 seconds and
  made a 29 MB PDF over imagery.
- A page that prints without map tiles is listed in the job's
  warnings as an incomplete page. If many pages are listed, check that
  the portal host can reach the tile server and that the basemap is not
  one of the blocked hosts.
- Failures are shown to the person as one plain sentence. The library
  text is in the `portal-worker` log, on the line that starts
  "Map book <id>".
- On an install that routes by address, the worker adds the org's
  forwarded host headers to requests that go to `portal-web` only, never
  to tile servers.

## Basemaps

A book refuses a basemap on `tile.openstreetmap.org` or the Carto
standard hosts when it is made, because their usage rules do not allow
bulk downloads. Use your own tile source or another provider.

## Limits that are not settings

- One book at a time for each organization.
- 200 MB of map data a page.
- 20,000 vertices in the lines or outlines sent for a strip or
  around-a-layer book. The dialog simplifies to fit.
- Finished books are kept 7 days, then expire and are deleted by the housekeeping job.
