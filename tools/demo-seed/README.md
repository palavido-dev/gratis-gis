# Demo example collections

A repeatable build of the example field collections on the demo portal. It
talks to the portal API, so it works on any install and is safe to rerun.

| Collection | Kind | What it shows |
| --- | --- | --- |
| Street Tree Inventory | map, points + Inspections table | classified map (condition), species pick list shared by form and layer, a layer rule that fills the common and Latin names from the species (works offline), calculated size class and work priority, conditional defects, barcode tag, required photos, GPS requirement, own-edit window |
| Sign Inspection | map, points + Readings table | barcode asset tag, category calculated from the sign code, damage questions that appear only when needed, signature, retroreflectivity result calculated |
| Park Amenities Condition Survey | map, polygons, points, table | three levels of related records, questions that change per amenity type, voice note, file upload, rating, hazard photo required |
| Invasive Species Sighting | form-first, no map to start | location question, species pick list, insect and plant questions, required photos, urgency calculated |
| Sidewalk and ADA Survey | map, lines, points | line capture, measurement limits, ADA status calculated from width and slopes, ramp and barrier layers, photo required on failure |

Every map layer is classified (colors by condition, status or severity) and
labeled. Data is invented: a few streets and parks in a small downtown.
Nothing describes a real agency's assets.

## Link a utility network to a collection

`link-network.mjs` makes a map of a Network item's pipes and valves and a collection on that map with the network
linked, so the field apps show Trace in the collection's map. The network and its layers must exist already.

```
node tools/demo-seed/link-network.mjs --key-file ~/.gg-demo-key --network "Kitchener Water Network"
```

Options: `--collection <title>`, `--center lon,lat` (default Kitchener), `--zoom`, `--access org|public`, `--dry-run`.
The key must own the network and its valves layer. Safe to rerun. It also adds a related "Valve exercising" table under the valves layer (date, turns, condition, operable, notes, photos) with its form, so a crew can open a valve and log an exercising visit.

## Run it

```
# Save a personal API key (Profile > API keys) to a file only you can read.
# Give it an expiry, and revoke it after seeding, before any golden retake.
node tools/demo-seed/check.mjs            # offline checks, no portal needed
node tools/demo-seed/seed.mjs --dry-run
node tools/demo-seed/seed.mjs --base https://demo.gratisgis.org/api --key-file ~/.gg-demo-key
```

`check.mjs` needs the form engine built (`pnpm --filter @gratis-gis/form-schema build`).
It finds it on its own from the repo root, or set `FORM_SCHEMA` to its folder.

Options: `--only trees,signs` (keys: trees, signs, parks, invasives, sidewalks),
`--reload` (load any seeded row the layer is missing; rows have fixed ids, so it cannot duplicate), `--photos <dir> --photos-module <file>` (see Photos), `--photos-only`,
`--access org|public`, `--today 2026-12-12`, `--key-file <path>`, `--no-polish`.

Reruns converge. Items are found by title (owned by the key's user) and updated.
A data layer's structure is written only when the layer is new, and records are
loaded only into a layer that has none, so a rerun never overwrites records
people have added. A feature that already has a photo is not given another. To rebuild one collection
from scratch, delete its data layer item first, then run with `--only`.

`polish.mjs` also rewrites the descriptions of the older hand-built examples
(Crew Daily Check-in, Stormwater Sampling). It never touches their data.

## Photos

Photo tooling is not in the repo: it reads local files and downloads images,
so it lives with the project files (`demo-seed-photos/` in the project files, and `C:\Users\matt\Workspace\demo-seed-photos` for the images: `fetch-photos.mjs`,
`photos.mjs`, and the curated CC0 set with credits). Records name their photos
(`tree-poor`, `sign-damaged`, ...). Attach them with

```
node tools/demo-seed/seed.mjs ... --photos <folder> --photos-module <path>/photos.mjs --photos-only
```

A record gets `<name>-1.jpg`, `<name>-2.jpg` in rotation, and a feature that
already has a photo is skipped. Images are public domain or CC0 only.

## Surviving the nightly reset

The demo resets at 04:00 UTC from a golden snapshot, so a run only sticks once
a new golden is taken (`GOLDEN_KEEP_USERNAMES=matt-operator infra/snapshot-golden.sh`).
Until then the nightly reset removes it. Rerunning this script after any
reset restores the collections from the repo.

## Adding a collection

Add a module to `collections/` that exports the shape described at the top of
`lib/build.mjs`, register it in `collections/index.mjs`, and run `check.mjs`.
Calculated answers that pick between several values use `ladder()` from
`lib/util.mjs`: the form engine's `if` takes plain values in its branches, not
another `if`.

## Checks

`check.mjs` runs the real form engine (`@gratis-gis/form-schema`, build it
first) over every sample record. It fails when a calculated answer disagrees
with the form, a required answer is missing, a value is outside its pick list
or range, a map class has no record, or a template names a missing field.

## The example town (city module)

`city/` builds the rest of the demo around the same streets: an invented town
called Harlow Falls with wards, public facilities, hydrants (with flow tests),
320 service requests (with a work log each), two maps, an operations
dashboard, four derived layers, a boundary, two example groups and a Start
here tour app. Every public title says "(example data)". Run from the repo
root:

```
node tools/demo-seed/seed.mjs --dry-run --only city
GG_API_KEY=... node tools/demo-seed/seed.mjs --only city      # --no-city skips it
```

- `--access org` (the default) makes the town's items public, because the demo
  tour is for signed-out visitors. Pass `--access private` on any other portal.
- Only the wards and service requests are marked Open data (CC0). Facilities
  and hydrants are not, so they stay out of open data pages, catalog feeds and
  search indexing.
- Rows have fixed ids and load into any sublayer that is empty, so a run that
  stopped halfway finishes on the next run.
- Dates are relative to the run day. After a golden retake they stop moving, so
  rerun the seed and retake golden now and then.
- Use a key with an expiry, and revoke it before any golden is taken.

### Report templates and server jobs

The city module always adds two report templates (service request, street tree
inspection). Two flags run background jobs and wait for them:

- `--travel-time`: drive-time areas (4, 6 and 8 minutes) around the three fire
  stations, saved as a new private polygon layer (a second run skips if the layer exists). Needs a routing region that covers
  the area (Admin > Routing).
- `--map-book`: a small PDF atlas of the town on the Explorer map, with an index
  of streets. Map books are on by default. The Explorer map's basemap must allow
  bulk tile downloads, so run `--map-book --basemap "Streets (hosted)"`; on
  OpenStreetMap the plan step is refused at once with a plain message. Prints a
  15-minute signed download link: do not paste a log that contains it.

Both are one-off checks, not part of the nightly content: run them once and
look at the result.
