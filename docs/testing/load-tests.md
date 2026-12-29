# Load tests

Measurements of how a small Azure install behaves under simulated phone
crews, on the versions named below. Read [README.md](README.md) first. These
are measurements of one setup, not a promise of capacity, and not a guarantee for
any later version.

All runs used k6 simulating phones doing a normal field sync: open a map, read
changes, post points, register and upload photos of about 2 MB. The "server time"
columns come from the portal's request log (`REQUEST_LOG=1`), which separates the
server's own time from what the load tool saw over its network link.

## L1. Single VM, bundled database (2026-12-23)

Setup: one VM with 4 vCPU and 16 GB, one data disk shared by the database and the
photos, one API process with a database pool of 25. The load tool ran from a
workstation on an ordinary office or home connection, so every request and every
photo crossed that link. Twenty test accounts were shared by all simulated phones,
so per-person limits saw 20 people, not 50 or 150. Application builds from
`main` between `f98512b5` and `81afc2c6`; the version of each run is in the
tables.

### Photos on, the link was the limit

| | 50 phones, admin accounts | 50 phones, contributor accounts | 150 phones, contributor accounts, 1 API process |
| --- | --- | --- | --- |
| Failed steps | 0 | 0 | 0.01 percent |
| Throttled answers | 0 | 0 | 0 |
| Photos sent | 5,379 (11.1 GB) | 5,648 (11.5 GB) | 10,361 (21.2 GB) |
| Whole sync pass p50 / p95 | 4.3 / 8.6 s | 4.4 / 8.4 s | 32.4 / 65.1 s |
| Server time, delta read p50 / p95 / p99 | not recorded | not recorded | 100 / 256 / 368 ms |
| Server time, post points p95 | not recorded | not recorded | 347 ms |
| Server time, map tile p95 | not recorded | not recorded | 128 ms |
| Server CPU average / max | not recorded | 26 / 49 percent | 49 / 76 percent |

Reading: the server answered in well under a second at p95 on every route, and the
multi-second times the load tool saw came mostly from its own network link and
from 150 phones uploading photos at once. This says the server was not the limit
at about 45 requests a second with photos, the rate of the comparable run (38,306
requests in about 14 minutes). The rate of the 150-phone column above was not recorded. It does not say what the server's limit is.

A run with two API processes was slower on the server side (delta p95 882 ms
against 256 ms, CPU up to 99 percent, database connections 61 against 35, lock waiters
24 against 3), so one API process stays the default on 4 vCPU. The cause was not isolated.

### Photos off, the server was the limit

150 phones, contributor accounts, no photos, 1 to 3 seconds between actions, 1 API
process, 2 minutes ramp and 6 minutes hold. About 50 requests a second on average
(peak 72), 13,459 points into one layer, no throttling, 0.15 percent failed steps.

| Route, server time p50 / p95 / p99 | Run F, `main` before PR 2051 | Run G, candidate build `81afc2c6` (PR 2051 and a write gate, PR 2044) |
| --- | --- | --- |
| Field access | 4,819 / 5,393 / 5,672 ms | 272 / 890 / 1,192 ms |
| Delta read | 820 / 1,054 / 1,171 ms | 315 / 601 / 729 ms |
| Post points | 3,232 / 3,726 / 3,965 ms | 7,425 / 8,746 / 9,250 ms |
| Map tile | 683 / 900 / 1,030 ms | 194 / 711 / 1,108 ms |
| Sessions waiting on a lock, max | 8 | none |
| Answers of 503 "layer busy" | 0 | 582 on the map tile route (5.2 percent of tile requests) |
| CPU average / max | 73 / 97 percent | 80 / 100 percent |

What was decided from it: PR 2051 (fewer queries for field access) was merged;
the write gate (PR 2044) was not, because it removed the lock waiters but did not
raise how fast one layer can take writes. The run cannot separate the effect of the
two changes. Writes to one layer happen one at a time, and this setup took about 25
points a second on one layer at most. A real crew of 50 people adding a point a
minute is under 1 a second, so this is headroom, not a normal load. The tile 503s
come from a concurrency cap on tile building; the cause was read from the code and
not confirmed on the box.

### What L1 does not show

- Real phones on mobile networks.
- Per-person behaviour with 150 distinct people.
- Longer sessions, a day of sync, database maintenance, or a very large layer.
- Disk limits under many parallel uploads, and web users mixed with phones.
- Anything above 150 phones.

## L2. Managed database against bundled database (2026-12-24)

Same VM, same build (images from `c511c85c3`), same data, run back to back. The
load tool ran on the portal VM itself, so portal times are worse than they would
be with the load coming from elsewhere, and this is not comparable with L1. 40
phones and 8 viewers on three accounts, photos on, 5 minutes at full load. Both
runs: no throttled answers and no failed steps. Server: Standard_D2ds_v5 with
`sslmode=verify-full`.

| Step, client time p50 / p95 / p99 | Managed database | Database on the VM |
| --- | --- | --- |
| Whole sync pass | 728 / 1,322 / 1,631 ms | 470 / 855 / 950 ms |
| Delta read | 94 / 160 / 254 ms | 28 / 40 / 56 ms |
| Post points | 37 / 73 / 92 ms | 22 / 38 / 55 ms |
| Register photo | 36 / 72 / 110 ms | 22 / 39 / 55 ms |
| Features page | 24 / 54 / 72 ms | 12 / 18 / 23 ms |
| Map tile | 26 / 81 / 117 ms | 12 / 26 / 35 ms |

The managed database was about 1.3 to 3.4 times slower per call at the median;
a whole phone sync still finished in under 2 seconds at p99. The likely causes are
the network hop, TLS and the smaller server, which were not measured apart. Not
tested: more than 48 users at once, a larger database.
