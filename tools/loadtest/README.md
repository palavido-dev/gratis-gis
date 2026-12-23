# Load test

A repeatable load test for one install. It answers: how many field phones can sync points with photos at the same time, and how many people can look at a map, before response times or errors climb on a given server?

It has two scenarios, run together or alone:

- **Field sync.** Each virtual phone repeats a sync pass: read field access, read what changed, post 1 to 3 points, then for every point send 2 to 5 photos of 1.2 to 3 MB each. The calls are the ones the phone apps make (`clients/android/feature/sync/BlobDrain.kt`): presign, `PUT` to the signed URL with no sign-in header, then register the attachment.
- **Map viewers.** Each virtual viewer opens a map, then pans three times, loading a 3 by 3 block of vector tiles and a page of features each time.

The photo bytes are random data between JPEG start and end markers. The server stores them and does not decode them, so the size and the upload path are real and the picture is not.

## What you need

- k6 (https://k6.io/docs/get-started/installation/). Nothing else to install in the app. The seed and cleanup scripts need Node 20 or newer and no packages.
- A **scratch install** to test. Never point this at a portal people use: it writes thousands of points and tens of gigabytes of photos. `seed.mjs`, `run.sh` and `cleanup.mjs` each refuse to run unless you type the server's host name (`--confirm-host`, or `CONFIRM_HOST` for `run.sh`), and the seed refuses a host name that starts with `demo`. A second seed refuses to overwrite the state file of the first.
- A second machine to run k6 from, on the same network as the server if you can. k6 on the server itself takes CPU from the thing you are measuring.
- An admin API key (Profile, API keys) in a file, for seeding and cleanup.
- A file of API keys for the test phones, one per line (`#` comments allowed). **Use contributor accounts, not admins.** A real crew collects as contributors, through the data collection. That path checks the collection, its map layers and its owner's edit right on every write, and an admin or the layer's owner skips most of it, so an admin-keyed run looks faster than a crew would see. The seed makes the layer, map and collection org-shared with a collection that lets collectors add and edit, which is all a contributor needs.
- How to make the test accounts: the admin routes refuse API keys, so create the accounts where your sign-in provider keeps users (in the bundled Keycloak: Users, Add user, set a password, and give each user the attributes `org` = your organization's slug and `org_role` = `contributor`; the role must be exactly `viewer`, `contributor` or `admin`). Then sign in to the portal as each account, open Profile, API keys, and make one key per account. API keys cannot mint API keys. If the keys file has fewer keys than virtual users, users share keys. That is fine for load, but the per-person request limits (when many organizations share a server) then see fewer people than the test pretends.

## Run it

From the repository root:

```
export CONFIRM_HOST=scratch.example.org   # the server's host name, typed by you
node tools/loadtest/seed.mjs --base https://scratch.example.org/api --key-file ./admin.key --confirm-host $CONFIRM_HOST
tools/loadtest/run.sh smoke ./phone-keys.txt           # one minute, 3 phones, checks the setup
tools/loadtest/run.sh 50 ./phone-keys.txt              # 50 phones and 10 viewers
tools/loadtest/run.sh 150 ./phone-keys.txt
tools/loadtest/run.sh 300 ./phone-keys.txt
node tools/loadtest/cleanup.mjs --key-file ./admin.key --confirm-host $CONFIRM_HOST
```

Each run ramps up for 2 minutes, holds for 10, and ramps down for 1. Results land in `tools/loadtest/results/` (ignored by git): a Markdown table and the full k6 summary as JSON.

To record the server side, run this **on the server** in another terminal for the whole run, then stop it with Ctrl-C:

```
tools/loadtest/monitor.sh tools/loadtest/results/users150-server.csv
node tools/loadtest/summarize.mjs tools/loadtest/results/users150-server.csv
```

It samples CPU, load, memory, swap, disk read and write, Postgres connections, sessions waiting on a lock, sessions idle in a transaction and the busiest container every 5 seconds. Many lock waiters mean writes to one layer are queuing on its item row, and each of them holds a database connection while it waits. If you have other monitoring or alerting on the server, pause it for the run, since a load test looks like an incident.

## Settings

Set these in the environment before `run.sh`:

| Variable | Default | Meaning |
| --- | --- | --- |
| `VIEWERS` | a fifth of the phones, at least 5 | Map viewers |
| `RAMP`, `HOLD` | `2m`, `10m` | Ramp-up and steady state |
| `PHOTOS_MIN`, `PHOTOS_MAX` | 2, 5 | Photos per point. `0` for both runs without photos |
| `PHOTO_KB_MIN`, `PHOTO_KB_MAX` | 1200, 3000 | Photo size |
| `POINTS_MIN`, `POINTS_MAX` | 1, 3 | Points per sync pass |
| `THINK_MIN`, `THINK_MAX` | 20, 60 | Seconds a phone waits between sync passes |
| `SCENARIO` | `mixed` | `field`, `viewers` or `mixed` |
| `USE_COLLECTION` | on | Send the data collection header like the phone apps. `0` turns it off |
| `LABEL` | `users<N>` | Name for the result files |

For server-side timing that does not include your network link, set these on portal-api for the run and restart it: `REQUEST_LOG=1` (one JSON line per request with `route` and `durationMs`, see `docs/operations/request-log.md`) and `METRICS_TOKEN` (32 or more characters, then read `GET /metrics` with `Authorization: Bearer <token>`, see `docs/operations/metrics.md`). Useful metrics: `gratisgis_db_pool_waiting`, `gratisgis_db_pool_connections` and `nodejs_eventloop_lag_seconds`. Compare the server's `durationMs` for a route with the k6 time for the same step: a large gap is the network, not the server.

To tell a slow link from a slow server, run once with photos and once without (`PHOTOS_MIN=0 PHOTOS_MAX=0`). Photos are almost all of the bytes, so if the no-photo run is fast on the same link, the link was the limit. A single machine running k6 also shares one connection for every virtual phone, so real phones on their own connections will not see the same upload times.

## Reading the results

- **Whole sync pass** is the time from the first call to the last photo registered. It is what a person waits for after pressing sync, and the number to watch first.
- The summary lists **429s by route**, with the number of active virtual users when each route first answered 429 and the median over all of them. That is the figure to compare with a real office, where many people share one address.
- A **429 (throttled)** count above zero means the server's request limit answered. The apps wait and retry, and so does the test, so these show up as longer passes, not as errors. A single machine looks like one address, while real phones come from many, so a 429 count in a run from one machine mostly says the test is harsher than reality on that one limit. Run from more than one address if you need it clean.
- **Failed steps** should be under 1 percent. Anything else is a result to look into before trusting the timings.
- On the server, watch for swap use above zero, Postgres connections near the pool size, and disk write holding at the disk's ceiling. The first of these to move tells you which resource to grow.

The `selftest/` folder checks the scripts against a small mock portal with no real server, so a change to the scripts can be tried first:

```
tools/loadtest/selftest/selftest.sh
```

## Cleaning up

`cleanup.mjs` trashes and purges the items the seed made (layer, map, collection) using the state file. Purging an item removes its rows but not the photo files. Afterward run Admin, purge orphaned uploads, then check the storage usage page, and delete the test accounts' keys.
