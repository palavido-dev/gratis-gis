# Travel time routing

Travel time areas for What's Here ("who lives within 10 minutes' drive") come from a
self-hosted [Valhalla](https://github.com/valhalla/valhalla) engine. Nothing is built,
downloaded or global by default: an admin picks regions on **Admin > Routing**, the way
the managed geocoder works.

## How it fits together

- **`routing` container** (VPS stack, `routing` profile). The published routing image
  (`infra/routing/Dockerfile`: Valhalla plus `supervisor.sh`, scanned in CI and patched for OS
  fixes), which `deploy.sh` pulls for the release when the profile is on. It builds tiles when asked and serves them on port 8002 inside the
  Compose network. It never publishes a port and never reaches the network.
- **portal-worker** downloads the chosen Geofabrik extracts into the shared `routing-data`
  volume and writes `request.json`. It then follows the container's `status.json` and
  `build.log` and copies them to the admin page.
- **portal-api** is the only caller. `POST /api/routing/isochrone` checks the request,
  checks with `/locate` that the point snaps to a road within 750 m (this is the check that
  refuses places outside the built area; the engine itself ignores `search_cutoff` and still
  draws rings for far points), draws the rings, and caches
  the answer by point, mode, times and build. At most four draws run at once per API
  process; beyond that the caller is told it is busy.
- The client registers each ring as an area of interest, so screening, org rules and
  expiry are the same as for a drawn polygon.

## Turning it on (VPS stack)

```
docker compose --profile routing up -d routing
```

Then open Admin > Routing, pick regions, and build. The page shows the download, the build
log and a test area. Until data is built and the engine answers, the Travel time mode stays
hidden. On a locked portal, set `ROUTING_REGIONS` (Geofabrik ids such as `us/west-virginia`)
instead of using the page.

The NAS stack pulls the same `ghcr.io/palavido-dev/gratis-gis/routing` image (a pasted compose
file has no checkout to mount from). Turn on its `routing` profile to start it. See
docs/truenas.md. The Valhalla digest is pinned once, in `infra/routing/Dockerfile`.

## What was measured (West Virginia, one region, 2026-11-29)

See `plan/routing-engine-comparison.md` in the project files. In short, Valhalla 3.9.3:

| | |
| --- | --- |
| Build | 21 to 23 s, 1.2 GB container at the peak (768 MB passes, 512 MB is killed) |
| Graph on disk | about 116 MB |
| Idle memory | 100 MB, up to about 0.9 GB after long requests |
| Serving limit | 1 GB survived load and parallel 120 minute requests; 512 MB did not |

Serving reads the tiles from one packed tar extract (`valhalla_build_extract`), as the
measurements did, and each thread's own tile cache is capped (`ROUTING_CACHE_BYTES`, 256 MB).
A build is refused above `ROUTING_MAX_EXTRACT_BYTES` of downloads (1 GiB by default) until
larger builds are measured.

The shared `routing-data` folder belongs to the group `gratis-routing` (gid 10100), set in
the portal-api image. portal-worker's user is in that group and the routing service runs as
`10100:10100`, so neither side needs root.

The container limit defaults to 1.5 GiB (`ROUTING_MEM_LIMIT`), which is enough for one state. Measured sizes:

| Regions | Limit | Result |
| --- | --- | --- |
| West Virginia | 1.5 GiB | Builds. Serving used 94 MB idle and 159 MB after six 60 minute drives (the pre-merge gate run). |
| West Virginia, Virginia and Ohio (about 860 MB of map data) | 1.5 GiB | Build killed while enhancing the graph. The admin page says the build ran out of memory. |
| West Virginia, Virginia and Ohio | 4 GiB, 2 build threads | Builds. The build peaked at 3.4 GiB in `docker stats`.[^cache] Serving used 54 MiB idle, 334 MiB just after the build, and up to 621 MiB after 60 minute drives. The build took about 6 minutes, after about 13 minutes to download the 860 MB of map data, 19 minutes in all. |

[^cache]: The container's memory reached the 4 GiB cap once file cache is counted. The build process itself peaked near 1.6 GiB, so there is little headroom.

4 GiB was measured for about 860 MB of map data. Use 1.5 GiB for one state, 4 GiB for roughly
three states like these, and give it more for anything larger. Raise the limit if a build is
reported as out of memory. `ROUTING_BUILD_THREADS` (default 2) trades build speed for less
memory at once. Other sizes have not been measured. Disk: the packed tiles and the unpacked
tile folder are both kept, so the three states above used about 3.1 GiB.

The API caps a trip at 60
minutes for every mode to keep memory down.

## Limits to know about

- **Drive times run 8 to 20% shorter than openrouteservice** on the same data and were not
  checked against real trips. The panel says the areas are estimates. Check a few known
  trips on your own roads before relying on exact minutes.
- Only one state was measured. Several states, elevation, time zones and time dependent
  routing were not. Do not scale the numbers up without measuring.
- No long soak was run (about 14 minutes of mixed load). Run one for a day or more on
  staging before a public launch.
- A rebuild is built beside the live tiles and swapped in with a short service restart.
  A failed rebuild leaves the old data serving. While it builds, the old data keeps
  serving, and a build peaked near 1.2 GB beside up to about 0.9 GB of serving, which is
  over the 1.5 GB default. If that is killed the build fails and the old data stays, so
  raise `ROUTING_MEM_LIMIT` if scheduled refreshes fail without a clear reason.
- If the container restarts during a build, the build is reported as failed and has to be
  started again.
- The engine returns a polygon for any point, even one in a region that was never built or
  26 km from a road, so portal-api refuses those itself using `/locate`. That check reads
  the snapped position (`correlated_lat`, `correlated_lon`) of the `/locate` answer. If a
  Valhalla upgrade renames those fields, every point will read as outside the regions (the
  API logs a warning once when it sees that). The `/locate` answers in `src/routing/fixtures/` are real Valhalla 3.9.3 recordings (they confirm
  those field names), so a rename shows up as a failing test when they are re-recorded.

## Tests

- `bash infra/routing/supervisor.test.sh` runs the supervisor against fake Valhalla programs.
- `apps/portal-api/src/routing/routing.spec.ts` covers the request checks, the engine
  answers, the snap check, the cache and the hidden state.
