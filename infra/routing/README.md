# Travel time routing

Travel time areas for What's Here ("who lives within 10 minutes' drive") come from a
self-hosted [Valhalla](https://github.com/valhalla/valhalla) engine. Nothing is built,
downloaded or global by default: an admin picks regions on **Admin > Routing**, the way
the managed geocoder works.

## How it fits together

- **`routing` container** (VPS stack, `routing` profile). A stock Valhalla image running
  `supervisor.sh`. It builds tiles when asked and serves them on port 8002 inside the
  Compose network. It never publishes a port and never reaches the network.
- **portal-worker** downloads the chosen Geofabrik extracts into the shared `routing-data`
  volume and writes `request.json`. It then follows the container's `status.json` and
  `build.log` and copies them to the admin page.
- **portal-api** is the only caller. `POST /api/routing/isochrone` checks the request,
  asks the engine where the point snaps (`/locate`), refuses a point with no road within
  750 m, draws the rings, and caches the answer by point, mode, times and build.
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

The NAS stack has no routing container yet: it is pasted from published images and has no
copy of `supervisor.sh` to mount, so it needs a published routing image first.

## What was measured (West Virginia, one region, 2026-11-29)

See `plan/routing-engine-comparison.md` in the project files. In short, Valhalla 3.9.3:

| | |
| --- | --- |
| Build | 21 to 23 s, 1.2 GB container at the peak (768 MB passes, 512 MB is killed) |
| Graph on disk | about 116 MB |
| Idle memory | 100 MB, up to about 0.9 GB after long requests |
| Serving limit | 1 GB survived load and parallel 120 minute requests; 512 MB did not |

The container limit defaults to 1.5 GB (`ROUTING_MEM_LIMIT`). The API caps a trip at 60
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
  A failed rebuild leaves the old data serving.
- The engine returns a polygon for any point, even one in a region that was never built or
  26 km from a road, so portal-api refuses those itself using `/locate`. That check reads
  the snapped position (`correlated_lat`, `correlated_lon`) of the `/locate` answer. If a
  Valhalla upgrade renames those fields, every point will read as outside the regions;
  `routing.spec.ts` holds the recorded answer to update.

## Tests

- `bash infra/routing/supervisor.test.sh` runs the supervisor against fake Valhalla programs.
- `apps/portal-api/src/routing/routing.spec.ts` covers the request checks, the recorded
  engine answers, the snap check, the cache and the hidden state.
