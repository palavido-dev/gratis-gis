# Utility network tracing: design study

Status: design only, no code. Written Dec 19 2026. Decisions recorded in section 8.

Goal: let a water, sewer or stormwater utility pick its pipe layers, click a
break, and see the valves to close and the customers who lose service. No
topology rules, no tiers, no subnetworks, no "validate" step.

The test for every decision below is one sentence: can someone who has never
heard the word "topology" get a correct answer in under a minute?

## 1. What users hate about the Esri tools (so we do the opposite)

Sources are linked. Items marked "general knowledge" are not verified in this
study and should be checked before we quote them anywhere public.

| Complaint | Evidence | What we do instead |
| --- | --- | --- |
| Steep learning curve, even for experienced GIS staff | An Esri Community thread on migrating: ["Seems like a steep learning curve even for experienced GIS folks"](https://community.esri.com/t5/campus-utility-mapping-community/migrating-to-utility-network/td-p/1238770) | Three questions to set up, four buttons to use |
| Migration is costly and mostly manual | [FME webinar summary](https://fme.safe.com/?p=215353): legacy schema collides with the manual effort, IDs and relationships are a core challenge, data quality must be remediated first | No migration. It runs on the layers already in the portal |
| Concepts to learn before the first trace | [Esri Canada comparison](https://resources.esri.ca/arcgis/5-differences-between-the-geometric-network-and-the-utility-network): structure vs domain networks, tiers, subnetworks, subnetwork controllers, trace configurations, network categories, traversability | None of these words appear in the product |
| Validate network topology and dirty areas | Community threads titled ["Validate doesn't validate (error) dirty..."](https://community.esri.com/t5/arcgis-utility-network-questions/validate-doesn-t-validate-quot-error-quot-dirty/m-p/1492802) and a support bug ["Slow performance when validating a utility network topology"](https://support.esri.com/en-us/bug/slow-performance-when-validating-a-utility-network-topo-bug-000149769). Esri documents [dirty areas](https://doc.esri.com/en/arcgis-pro/latest/help/data/utility-network/dirty-areas-in-a-utility-network.html) as something editors must manage | No validate button, ever. The graph updates itself after edits and a trace never runs on stale data |
| Error features with codes that need a manual to read | [About error features](https://doc.esri.com/en/arcgis-pro/3.7/help/data/utility-network/about-error-features.html) | Problems are written as sentences ("This pipe end is 0.8 m from the next pipe") with a Fix button |
| Heavy platform requirements (general knowledge) | Enterprise, branch versioning, asset group and asset type setup, network rules | Works on any layer in the portal, hosted or imported |

Esri's traces are more powerful than what is proposed here (electric phases,
traversability, containment). That power is the source of the complexity.
We are deliberately building the 90 percent water, sewer and storm case and
saying so. Electric and gas are out of scope.

## 2. The user's whole experience

### Setup (once per network, about two minutes)

Create a **Network** item. A short wizard asks three things, pre-filled by
guessing from layer names, geometry types and field names:

1. Which line layers are the pipes? (one or more)
2. Which point layers are valves? (optional but needed for isolation)
3. Which point layer is customers, meters or service connections? (optional)

Two optional extras, shown only as "Add" links, not as required steps:
sources (tanks, pumps, treatment plants, reservoirs) and
outfalls/discharge points. They sharpen results and the checker nudges for
them when it matters.

No tolerance field, no rule table, no tier picker. The wizard ends by running
the connectivity checker (section 4) and showing the score. Presets "Water",
"Sewer" and "Storm" only change wording and which traces are offered.

We should not call the item "Utility Network": that is Esri's product name.
"Network" and "Trace" are the agreed names (section 8).

### Using it

On a map, **Trace** opens a panel. Click a pipe (or a valve, or a spot on a
pipe). Four plain buttons:

- **Shut off here** (isolation): shows the valves to close, the stretch of
  main that goes out, and the customers who lose service.
- **Everything connected**
- **Upstream** (sewer and storm: "What drains to here". Water: "Back toward
  the source")
- **Downstream** (sewer and storm: "Where does it go". Water: "What this
  feeds")

The result is highlighted on the map with a side list:

- Valves to close, numbered on the map and in the list, with their IDs.
- Customers affected (count and list). One dropdown, "Add up a column",
  sums any numeric customer column (use, demand, units) so "demand lost" needs
  no setup.
- **Valve won't turn**: tap a valve and mark it broken. The trace instantly
  widens to the next valves out. This is the real-world question every
  operator asks and Esri makes it a configuration exercise.
- Download CSV (affected customers with their contact columns, for the
  notification call list), copy link, print to the map book.

## 3. How connectivity is inferred (automatic, with no settings)

Data is stored as EPSG:4326 in the observation log
(`data_layer:<itemId>:<layerId>` keys), not in per-layer tables, so the
network is built from a read of the current truth of the chosen layers into a
derived cache (section 5). Distances are computed after projecting to the
local UTM zone so the tolerance is in real meters.

Rules, each of which is a plain sentence the user can read in the Help page:

1. **Pipe ends that meet are connected.** Pipe endpoints within a small
   tolerance of each other form one junction. Default tolerance 0.5 m. This
   is the only built-in number, it is not user-editable in v1, and the
   checker reports the near-misses just outside it.
2. **A pipe that ends on another pipe's side is connected (a tee).** An
   endpoint within tolerance of another pipe's interior splits that pipe
   virtually at that spot. Source data is not edited.
3. **Crossing lines are never connected.** Only ends and tees connect. Water
   crossovers and storm crossings are normal and silent connection would give
   wrong answers.
4. **A valve closes the pipe it sits on, at the spot it sits.** A valve point
   within tolerance of a pipe is snapped to the nearest point along that pipe
   and splits it virtually. A valve at a junction closes only the pipe it was
   snapped to, not the other pipes meeting there. This matches how field
   crews think ("the valve on the east leg") and avoids the usual
   terminal-configuration setup. A valve exactly at a pipe end belongs to the
   nearest pipe.
5. **Valve state is read if it exists.** A field named like status, state,
   open, normal position or operable is detected. Closed valves are treated
   as already shut (they form zone boundaries). If no such field exists all
   valves are treated as open and operable.
6. **Customers attach to the nearest pipe** within 50 m (points) or the pipe
   nearest the parcel/building centroid. A customer with no pipe nearby is
   reported by the checker, not silently dropped.
7. **Flow direction.**
   - Water (pressurized): direction is derived, not stored. "Upstream" means
     the way back toward sources, computed from shortest hops to the nearest
     source. Without a source layer upstream/downstream is hidden, and the
     checker asks for one.
   - Sewer and storm (gravity): use invert elevation fields if detected
     (upstream/downstream invert, rim and depth), otherwise the digitized
     direction of the line. The checker flags pipes that run uphill and
     points where flow goes nowhere.

Everything is stated, none is configured. If a client's data breaks a rule,
the answer is "fix the data" (guided by the checker) or, later, a per-network
override. That is a deliberate trade for simplicity.

## 4. The connectivity checker

The real adoption risk is dirty data. Esri migrations are hard mostly
because of it, and our "no setup" promise only holds if the first run shows
honestly what is wrong and makes fixing it fast.

It runs right after setup and again whenever the network changes. It shows
one headline ("Your network is 97% connected. 14 things to look at.") and a
worklist **sorted by impact**, such as "Fixing this joins 340 pipes (6.2 km)
to the main network", not by error code.

Checks, each worded as a sentence:

| Check | Plain wording | One-click action |
| --- | --- | --- |
| Near-miss gap | "This pipe end stops 1.3 m short of the next pipe" | Connect them |
| Loose end | "This pipe ends in the middle of nowhere" | Mark as a real dead end, or send to field |
| Floating valve | "This valve is 6 m from the nearest pipe" | Move it onto the pipe (or ignore) |
| Island | "These 18 pipes aren't connected to the rest of the network" | Show the closest spot to join |
| Customer with no pipe | "No pipe within 50 m of this address" | Pick a pipe |
| Doubled pipes | "These two pipes lie on top of each other" | Merge or ignore |
| Zero-length or self-closing pipe | "This pipe starts and ends in the same spot" | Open the record |
| Flow direction (gravity) | "This pipe runs uphill" | Flip it |
| Missing sources/outfalls | "Water has nowhere to come from. Add the layer with tanks and pumps" | Add layer |

The **Connect them** action stores a virtual link: non-destructive, source
geometry untouched (Matt's call, section 8). Every link is flagged, shown on
the map in its own style and counted in the headline, so a network patched by
links is never mistaken for a clean one.

Issues the user dismisses ("this dead end is real") are remembered and never
nag again. Issues can be turned into a **Network issues** collection in the
field apps so crews verify loose ends on site, which reuses the existing
collection and related-records machinery.

**There is no validate step.** The graph rebuilds itself after edits (debounced a few seconds after the last edit). A trace
request that finds the cache older than the newest edit rebuilds first and
shows "updating, about 3 seconds" rather than answering from stale data. Rebuild is
global at v1 and moves to local (only the neighbourhood of changed features)
when networks above roughly 200k pipes need it.

## 5. Technical approach (no Java, no new heavy services)

**pgRouting is not required.** pgRouting is built for shortest-path and cost
routing. Our questions are connected components and breadth-first walks over a
small graph, which plain SQL and a short TypeScript routine do well. Skipping
it avoids adding an extension to the custom Postgres image and a licensing
question (pgRouting is GPL, to be confirmed against our AGPL stance). If a
later feature needs routing costs on the pipe graph, revisit.

Pieces:

1. **Build** (a worker job, same pattern as the derived-layer cache refresh):
   read current truth of the pipe, valve, customer and source layers, project to
   UTM, then in PostGIS:
   - cluster pipe endpoints with `ST_ClusterDBSCAN(eps = tolerance, minpoints = 1)`
     to get junction nodes,
   - find tees with a tolerance-box join on the geometry index and
     `ST_LineLocatePoint`,
   - snap valves and customers with `ST_LineLocatePoint` to the nearest pipe,
   - cut pipes at valves to produce **edges**.
2. **Cache tables** keyed by network item id: `net_node`, `net_edge`
   (pipe id, from node, to node, length, direction), `net_valve`,
   `net_customer`, `net_segment`. They carry `org_id` and fall under the same
   row-level security as the rest of the hosted schema (verify against the
   RLS rules before building).
3. **Segments.** Remove the valves and label connected components of what is
   left (union-find). Each component is a **segment**. The result is a tiny
   graph: segments are nodes, valves are edges. A 200k-pipe network with 10k
   valves reduces to about 10k nodes.
4. **Traces run on the small graph**:
   - *Isolation:* find the segment under the clicked pipe. The valves
     around it are the valves to close. Customers are those attached to that
     segment. Then walk from the sources over the still-open graph;
     segments no longer reachable also lose service and their customers are
     added, marked "downstream, loses supply".
   - *Valve won't turn:* mark the valve inoperable, merge the two segments it
     separated, recompute the boundary.
   - *Connected, upstream, downstream:* a BFS from the edge over the full
     edge graph, honouring direction.
   - Cost is milliseconds once the cache is warm. Same code path serves the
     portal API, a server-rendered map-book figure and, later, the field apps.
5. **API:** `POST /networks/:id/trace` with `{ kind, at: {pipeId | point},
   brokenValves[] }`, returning pipe ids, valve ids with positions, customer
   ids, summary numbers, and a GeoJSON highlight. Authorization is the
   caller's access to the underlying layers, exactly as for any read.
6. **Field apps (later):** the segment graph carries no geometry, so it is
   small enough to include in an offline package. The algorithm is about a
   hundred lines. It can live in the shared `field-engine` (which iOS already
   reuses through JavaScriptCore) or be ported to Kotlin; to be confirmed when
   that phase starts. A crew then taps a pipe on a phone with no signal and
   sees valves to close.

## 6. Where it shows up

- **Portal map viewer:** Trace panel (section 2) and a Network checker page.
- **Network item page:** the score, the worklist, the three setup answers.
- **Map book:** an isolation result can be placed on a page for a shutdown
  notice packet.
- **Field apps (PWA, Android, iOS):** "Shut off here" on a tapped pipe, and the
  Network issues collection for loose ends.
- **Assistant / MCP:** a `trace` tool ("which valves isolate pipe 4521?")
  once the API exists. Cheap and fits the existing assistant tools work.
- **Later, same segment graph, almost free:** a "Which valves matter most" report
  (customers lost by closing each valve), planned-shutdown planner for
  several pipes at once, and hydrant/flushing zones.

## 7. Hydraulics later: EPANET and SWMM

Demand, capacity, pressure and flow need a hydraulic model, not a trace.
EPANET (water) and SWMM (sewer, storm) are the standard free engines from the
US EPA. Both are written in C (no Java) and WebAssembly builds exist
(for example epanet-js); licensing should be confirmed before we ship either.

Why this is a separate and later track:

- Models need inputs the GIS rarely has: pipe roughness, node elevations,
  pump curves, tank levels, boundary conditions. SWMM adds rainfall and
  subcatchments.
- Calibration and sign-off is engineer territory. Most utilities already own
  WaterGEMS, InfoWater or similar.
- An answer that looks authoritative and is not is worse than no answer.

Recommended order, smallest and safest first:

1. **Export to EPANET .inp** from the network we already have: pipes with
   diameter and material, junctions with demand summed from the customers
   attached nearby, sources as reservoirs/tanks. Engineers can open it in
   their own tools. Value is high, risk is low.
2. **Run EPANET in the portal** and color pipes by pressure and velocity,
   with a clear "screening, not an engineering study" label, and only when
   the required inputs are present. The checker lists what is missing.
3. **SWMM** for sewer and storm, which needs hydrology inputs. Defer until
   a real client asks.

We do not recommend a "capacity" heuristic (demand versus diameter) without a
real model. It would be easy to build and dangerous to trust.

## 8. Decisions

Matt answered these on Dec 19:

1. **Connect action: virtual link, and flag it.** "Connect them" stores a
   non-destructive link and leaves the source geometry alone. Every virtual
   link is marked in the checker and on the map (a distinct "joined by link"
   style and a count in the headline) so nobody mistakes a patched network for
   a clean one, and so the data can be fixed at the source later. A separate
   "also fix my data" action stays a possible later addition and is not part
   of v1.
2. **Hydraulics order: EPANET export first, running models later.** Agreed.
3. **Names: "Network" item and "Trace" tool.** Agreed. The Esri product name
   is avoided.
4. **Test data: public data only.** Client data cannot be used. The spike
   dataset is below.

### Spike dataset

**City of Kitchener, Ontario open data** (water mains, water valves, water
hydrants, sanitary pipes), published through the city's GIS open data site
with field-level metadata at
[app2.kitchener.ca](https://app2.kitchener.ca/appdocs/GISImages/GIS_Web_External/GIS_Metadata_Open_Data/OpenDataHome.html).

- **License:** [Open Government Licence, City of Kitchener v1.0](https://www.kitchener.ca/en/council-and-city-administration/open-data-licence.aspx).
  Commercial use and redistribution are allowed and credit is not required.
  Suggested credit: "Contains information licensed under the Open Government
  Licence - The Corporation of the City of Kitchener." We should still credit.
- **Why it fits:** it has the layers we need in one place, and the valve
  metadata is close to our rules. The valve layer carries `STATUS`
  (open, closed, partially open), `INTENDED_OPERATING_POSITION`,
  `DEFICIENCY` (includes "broken, not operable") and `REL_WATMAINID`, which
  names the main each valve belongs to. That gives us **ground truth to test
  rule 4** (a valve closes the pipe it sits on) and to test status detection
  (rule 5). The metadata also says valves "are simply points that are placed
  on top of pipes" and are "not part of actual network", so the data is not
  built from an enforced topology and should show realistic gaps. That
  messiness is the point of a spike, but it is an inference from the
  metadata, not something checked on the downloaded data.
- **Water layers and sewer layers** come from the same publisher, so one
  spike covers both the isolation case and the gravity case.
- **Backup:** City of Niagara Falls publishes water system valves under the
  [Open Government License 2.0](https://niagaraopendata.ca/dataset/niagara-falls-water-system-valves/resource/43366342-c7a9-4642-b05a-a30d43ad539a).
  A matching mains layer was not found in this search. Seattle's
  [water mains](https://catalog.data.gov/dataset/water-mains) are open but the
  page states no license, excludes transmission mains for security reasons and
  has no valve layer, so it is a poor fit. Phoenix and ACT Government
  (Australia) also publish valves and mains; their license pages could not be
  read in this search, so they are unverified.

Not yet checked: that the Kitchener files download cleanly, their coordinate
system, and their real gap and island rates. The first task of phase 0 is to
download them and report those numbers before any building starts.

## 9. Phases and effort

All estimates are rough and assume focused work by the existing worker-thread
process. They are guesses until the spike runs.

| Phase | What | Estimate |
| --- | --- | --- |
| 0 | Spike on the Kitchener open data (section 8): build the graph, measure gap and island rates, check the 0.5 m default | Done Dec 19 (about half a day), results in section 11 |
| 1 | Network item, setup wizard, graph build, connected/upstream/downstream API and map Trace panel | 2 to 3 weeks |
| 2 | Isolation, valves to close, customers, "valve won't turn", CSV, "add up a column" | 1 to 2 weeks |
| 3 | Connectivity checker, worklist, fixes, dismissals | 2 to 3 weeks |
| 4 | Field apps: PWA, then Android and iOS offline trace, Network issues collection | 3 to 5 weeks |
| 5a | EPANET .inp export | 1 to 2 weeks |
| 5b | Run EPANET and map results | 3 to 5 weeks |
| 5c | SWMM | 2 to 3 months |

Phases 0 to 3 are the useful product (roughly 6 to 9 weeks) and can ship
without 4 and 5.

## 10. Risks and what we will not do

- **Dirty data is the main risk.** A trace on a half-connected network gives
  confidently wrong answers. Mitigation: every result shows its confidence
  line ("This trace crosses 2 unresolved gaps") and links to the checker.
- **Valve ambiguity at junctions.** The "closes the pipe it sits on" rule is
  right most of the time and wrong sometimes. The phase 0 spike should count
  how often.
- **Pressure zones.** Normally closed valves matter. Rule 5 covers the common
  case; anything finer needs a status field.
- **Scale.** Fine to about 200k pipes with a full rebuild. Above that we
  need the local rebuild.
- **Not building:** electric phases, containment/attachment associations,
  tiers, subnetwork management, versioned design scenarios.

## 11. Phase 0 spike results (Dec 19)

Run on the City of Kitchener open data: 16,239 main line parts (940 km),
8,405 valves, 4,860 hydrants, downloaded Dec 19 2026. The script and raw
output are in the project files under `plan/utility-tracing-spike/` and are
throwaway analysis code, not product code. Distances use UTM zone 17N.

**What was tested:** connectivity by touching ends and tees at several
tolerances, how valves sit on pipes, and the shut-off trace (cut every pipe
at its valves, label the connected pieces, report the valves around the piece
under a clicked pipe). **Not tested:** customers, sources and the
"downstream loses supply" step, flow direction, sewer or storm data, and any
real shutdown record. The valve data has no record of what crews actually
close, so correctness is measured only against what the data itself says.

### Findings

1. **This data is much cleaner than expected.** My guess that it would be
   messy, based on the metadata, was wrong. Kitchener's mains are already split
   at valves, so 97 percent of valves sit within 0.5 m of the end of their
   main, and 100 percent are within 0.5 m of some pipe (99.9 percent within
   0.1 m). A well-run city is the easy case. Client data will be worse, and
   one clean city does not prove the rules. A second, messier dataset is
   still needed.
2. **Connectivity at 0.5 m works.** 96.1 percent of pipes land in one
   connected network. Raising the tolerance to 1 m moves that to 96.8 percent
   and 2 m to 96.9 percent; 5 m adds nothing. The rest is a small number of
   genuine separate pieces (509 pipes in six small groups at 5 m, three of
   them single pipes), which the checker would list as islands. 0.5 m is a
   reasonable default; 1 m would catch a few more near-misses.
3. **Gaps are rare but real.** 911 of 32,478 pipe ends (2.8 percent) touch
   nothing at 0.5 m. 437 of those have no other pipe within 10 m and are
   plausible true dead ends. About 360 lie 0.5 to 10 m from another pipe
   (55 within 1 m, 97 at 1 to 2 m, 122 at 2 to 5 m, 84 at 5 to 10 m). That is
   the checker's near-miss worklist: a few hundred items for a 940 km system,
   workable one at a time.
4. **The shut-off trace gives believable answers.** On 3,000 random pipes with
   the "valve closes the pipe it sits on" rule: median 3 valves to close, 90th
   percentile 4, maximum 10; median 126 m of main out of service, 90th
   percentile 323 m, and no result longer than 2 km. Fewer than 1 percent of
   valve cuts separate nothing (71 of 8,385), so the valve data is not
   riddled with redundant points. The largest connected piece is 6.8 km
   (the second is 2.0 km), worth a look as possible missing valves or a
   transmission main.
5. **The valve rule matters less than feared here, but it is not proven.**
   Three rules were compared: nearest pipe only, the main the valve names in
   its own `REL_WATMAINID` field, and every pipe within 0.5 m. Segment counts
   and outage lengths came out close (about 6,700 segments, median 115 m in
   each). The nearest-pipe rule produced the same valve list as the named
   main for 75.6 percent of sampled pipes. The other rules differ mostly where
   several pipes meet at a valve. The named-main field is a weak oracle (it
   says which main, not which leg of a tee the valve closes), so these
   numbers show the rules agree on a clean network, not that any is right.
   Real shutdown records, or a utility's valve-closing practice, would be the
   only true test.
6. **Valve status is usable.** 229 valves are closed (and meant to be), 23
   are closed but meant to be open, 3 are partly open, and 55 are tagged
   "pressure zone boundary". The `STATUS` and `INTENDED_OPERATING_POSITION`
   fields are enough to apply rule 5, and the boundary valves are exactly why
   closed valves must count as already shut.

### Bug found along the way (worth keeping in mind)

My first version gave nonsense (one segment holding 94 percent of the
network). The cause was a tolerance edge case: a pipe end that touches a
valve cut by less than rounding error was joined to the wrong side of the
cut, bridging it. The fix is a rule the real build must keep: **anything that
touches a pipe within the tolerance of its end belongs to that end's piece, not
the nearest side of a cut.** This is the kind of silent error that would give
confidently wrong shut-off lists, so the build needs a test that cuts a pipe at
a valve and asserts the two sides stay separate.

### Revised estimates

Phase 0 is done and cost about half a day, inside the 3 to 5 day guess.
Speed is not a worry: the full build (16k pipes, 8k valves, several
variants) runs in seconds in an unoptimized script, so a rebuild on edit is
comfortable up to the 200k-pipe target without local rebuilds. Phases 1 to 3
keep their sizes. Two additions: a **second test dataset that is messier**
(add 2 to 3 days of spike, before phase 1 is committed to) and a **real-world
check of the valve rule** with someone who has run shutdowns (no effort for
us, but it should happen before launch).

### Open issues for the build

- Keep the 0.5 m default, and consider 1 m for the near-miss finder.
- At junctions of three or more pipes (111 of the 8,405 valves here), the
  valve data cannot tell which leg is closed. The conservative rule is to
  close only the one pipe the valve is closest to or named for, which
  over-reports outage rather than under-reporting it.
- Customers, sources, flow direction and sewer data are untested and are the
  next spike items after a messier dataset.
