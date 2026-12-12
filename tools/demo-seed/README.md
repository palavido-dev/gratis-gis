# Demo example collections

A repeatable build of the example field collections on the demo portal. It
talks to the portal API, so it works on any install and is safe to rerun.

| Collection | Kind | What it shows |
| --- | --- | --- |
| Street Tree Inventory | map, points + Inspections table | classified map (condition), species pick list shared by form and layer, calculated size class and work priority, conditional defects, barcode tag, required photos, GPS requirement, own-edit window |
| Sign Inspection | map, points + Readings table | barcode asset tag, category calculated from the sign code, damage questions that appear only when needed, signature, retroreflectivity result calculated |
| Park Amenities Condition Survey | map, polygons, points, table | three levels of related records, questions that change per amenity type, voice note, file upload, rating, hazard photo required |
| Invasive Species Sighting | form-first, no map to start | location question, species pick list, insect and plant questions, required photos, urgency calculated |
| Sidewalk and ADA Survey | map, lines, points | line capture, measurement limits, ADA status calculated from width and slopes, ramp and barrier layers, photo required on failure |

Every map layer is classified (colors by condition, status or severity) and
labeled. Data is invented: a few streets and parks in a small downtown.
Nothing describes a real agency's assets.

## Run it

```
export GG_API_KEY=ggk_...        # a personal API key (Profile > API keys); never printed
node tools/demo-seed/check.mjs   # offline checks, no portal needed
node tools/demo-seed/seed.mjs --dry-run
node tools/demo-seed/seed.mjs --base https://demo.gratisgis.org/api
```

Options: `--only trees,signs` (keys: trees, signs, parks, invasives, sidewalks),
`--reload` (add records to a layer that already has some), `--photos <dir>`,
`--access org|public`, `--today 2026-12-12`, `--key-file <path>`, `--no-polish`.

Reruns converge. Items are found by title (owned by the key's user) and updated.
A data layer's structure and records are written only when the layer is new, so
a rerun never overwrites records people have added. To rebuild one collection
from scratch, delete its data layer item first, then run with `--only`.

`polish.mjs` also rewrites the descriptions of the older hand-built examples
(Crew Daily Check-in, Stormwater Sampling). It never touches their data.

## Photos

Photos are not in the repo. `fetch-photos.mjs` pulls public domain and CC0
images from Wikimedia Commons into a folder and writes `CREDITS.md`. Look
through them, delete what does not fit, then seed with `--photos <folder>`.
Records name their photos (`tree-poor`, `sign-damaged`, ...); a record gets
`<name>-1.jpg`, `<name>-2.jpg` in rotation. Photos attach only to records the
run creates, so seed photos together with the records.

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
