# GratisGIS MCP server

A small [Model Context Protocol](https://modelcontextprotocol.io) server that
exposes a GratisGIS portal to MCP clients (Claude Desktop, Cursor, custom
agents). Connects over stdio. Eleven read tools, plus two write tools that are
off unless the operator turns them on (see
[Read-only by default](#read-only-by-default)).

The server ships with the platform under AGPL-3.0-or-later and works
against any GratisGIS portal you can sign into.

## Tools

### Phase 1 (read)

- `list_items`: browse items the caller can read, filtered by type (or
  `types`), free text, `bbox`, `mine` or `ownerId`. Returns
  `{items, total, offset, nextOffset}`; pass `nextOffset` back as `offset`
  for the next page.
- `get_item`: metadata for a single item by id. The type-specific `data`
  blob is replaced by a short outline (`dataSummary`) unless you pass
  `include: "full"`; a blob over 60,000 characters is trimmed to the
  outline with a note.
- `read_layer_features`: GeoJSON FeatureCollection for a `data_layer`,
  geometry included, capped per call (default 100) so a large layer cannot
  exhaust the model context.
- `describe_layer`: what a data layer holds before you query it: geometry
  type, a live feature count (under the caller's own limits), extent, and
  every field with type, label and pick-list values, plus related tables.
- `query_features`: rows from a layer, filtered (`where`, the portal's
  filter shape: `combinator` and `clauses` with ten operators), by `bbox`,
  free text, sorted, limited to chosen `fields`, as of a past instant
  (`at`). Default 50 rows, no geometry; ask for `centroid`, `bbox` or
  `full` geometry. Reports `truncated` and, when truncated, the real total.
- `aggregate_features`: count, countDistinct, sum, avg, min, max, wavg,
  area and length, optionally grouped, filtered, binned into a histogram,
  and as of a past instant. One call answers "how many" and "by county"
  without reading rows.
- `find_features`: find a feature anywhere in a layer by a piece of text,
  with a point on each hit.
- `get_feature`: one feature by id, with geometry and, on request, its
  related records.
- `describe_map`: a saved map's layers, their source data layers, filters
  and basemap, in a few hundred tokens instead of the raw blob.
- `geocode`: an address or place name to coordinates, through the portal's
  own geocoder (`geocoding_service` item; the first readable one unless you
  name it).
- `isochrone`: the area reachable from a point in 1 to 4 trip times (up to
  60 minutes; drive, bicycle or walk), from the portal's routing engine.
  Needs routing to be set up on the portal.
- `whats_here`: one call that summarises many layers for one place: a
  point and radius, a shape, or a drive-time area, across every data layer
  a map draws or a list of layers. Counts by default; sum, average, area
  and length work too. Each layer is read as the caller, so geographic
  limits and own-rows scope apply, also with a read-only API key.
- `list_tools_for_layer`: the portal's saved Tool items that can take a
  given layer, with their parameters, so `run_tool` is discoverable.
- `search_catalog`: public OGC API Records catalog via
  `GET /api/public/ogc/collections/catalog/items`. Filter with `q`,
  `type`, and optional WGS84 `bbox`. Caps: limit default 25 / max 100;
  bbox area ≤ 100 square degrees. **Does not require a token** — returns
  only public open data layers. Private / org catalogs still need `list_items` with
  an API key.
- `query_osm`: OpenStreetMap Overpass query via `GET /api/osm/query`.
  Requires a WGS84 bbox; supports iD `presetIds` or relational
  `anchorPresetId` + `conditions`. Caps: bbox ≤ 1 square degree, at most
  5000 features (default 1000). Unbounded queries are refused. Uses the
  org `osmOverpassEndpoint` when set. Safe with a read-only API key.

### Phase 2 (write)

Requires `GRATIS_MCP_ALLOW_WRITES=1` on the MCP server **and** a
non-read-only portal API key (and `can_publish_items` for creates).
Without the env flag these tools are not listed and are refused by name.
Read-only keys still work for Phase 1; portal-api returns 403 on these
POSTs.

- `run_tool`: execute a Tool recipe (`POST /api/tools/:id/run`). Use
  `get_item` first to discover `data.action.parameters`.
- `save_osm_query_as_layer`: run an OpenStreetMap query on the portal and
  save the result as a new private data layer in one step
  (`POST /api/osm/save-as-data-layer` with a `query`), so nothing is
  re-typed through the model. Same bbox and feature caps as `query_osm`;
  refuses a query that matches nothing; adds the OpenStreetMap credit to the
  layer description. Use this instead of `query_osm` plus
  `create_data_layer_from_geojson`.
- `create_data_layer_from_geojson`: create a v3 `data_layer` from GeoJSON
  features, or append into an existing `itemId`. Feature `id` values that
  are UUIDs become idempotent `globalId`s. Batches of at most 5000. If a
  batch fails, the result still reports the `itemId` and how many
  features landed, so the agent can resume into that item instead of
  creating a second one. New layers are private unless
  `GRATIS_MCP_MAX_ACCESS` allows `org` or `public`; appending into an
  existing item wider than that ceiling is refused too.

## How it is built

Each tool is defined once, in `src/tool-*.ts`, with a zod schema; the JSON
Schema a client sees is generated from it, so the two cannot disagree. The
registry (`src/registry.ts`) knows nothing about transports: a transport
builds a per-call context (a portal client holding that caller's
credential) and calls `callTool`. `src/index.ts` is the stdio transport.
Tools are thin facades over portal-api routes, so every check the portal
makes (sharing, geographic limits, row scope) applies to them. The server
sends short instructions on connect (`src/instructions.ts`) and reports the
release version from `package.json`.

Tool names, inputs and result shapes are versioned public surface (see
`docs/VERSIONING.md`). The item type list in `src/item-types.ts` is a copy
of `packages/shared-types`; `item-types.spec.ts` fails when they differ.

Every query tool goes through the same portal-api routes the web app uses,
so a person's geographic limit, boundary clip and own-rows scope apply to the
answer. Results name the item's portal page in `url`. Provider keys the
portal fills into keyed basemaps (`resolvedTileUrl`, `resolvedStyleUrl`) are
stripped from every response before a tool sees it.

Optional `GRATIS_GIS_WEB_URL` is the portal's web address, used for links in
results. Unset, the server reads it from `/api/portal-info`.

## Read-only by default

Feature attributes, item descriptions and OpenStreetMap tags are written
by other people (for OSM, by anyone). An agent that reads them can be
steered by text inside them. The server limits what such text can do:

| Variable | Default | Effect |
| --- | --- | --- |
| `GRATIS_MCP_ALLOW_WRITES` | off | `1` lists and allows `run_tool` and `create_data_layer_from_geojson`. Anything else keeps them hidden and refused. |
| `GRATIS_MCP_MAX_ACCESS` | `private` | Widest sharing a write tool may create or append into: `private`, `org` or `public`. |

Every result that carries portal or OSM content is wrapped in an
`<untrusted-data source="..." boundary="...">` block with a random
boundary and a note telling the model to treat it as data. That helps;
it does not make prompt injection impossible. A read-only API key is
still the strongest control, and auto-approving write tools in your MCP
client is not recommended.

**Upgrading:** earlier versions exposed the write tools whenever the
server ran. If you use `run_tool` or `create_data_layer_from_geojson`,
add `GRATIS_MCP_ALLOW_WRITES=1` to the server's `env`, and
`GRATIS_MCP_MAX_ACCESS=org` or `public` if agents should be able to
share layers that widely.

## Quick start

```bash
# From the repo root. This is a pnpm workspace: installing inside
# apps/portal-mcp instead would build a nested node_modules and
# bypass the lockfile.
pnpm install
pnpm --filter @gratis-gis/portal-mcp build

# Set the portal base URL + a portal API key (ggk_...)
export GRATIS_GIS_BASE_URL="https://demo.gratisgis.org"
export GRATIS_GIS_TOKEN="ggk_..."

# Run directly to test
node apps/portal-mcp/dist/index.js
```

The server speaks the MCP stdio transport; running it directly from a
terminal is only useful for verifying the binary starts. Real usage is via
an MCP client.

Without `GRATIS_GIS_TOKEN` the server still starts and still answers
`list_tools`. `search_catalog` works without a token (public Records
only); every other tool returns the "token is not set" message as an
error. That is deliberate. It used to exit at startup instead, which an MCP
client could only report as a bare "server disconnected".

## Running it during development

This server is deliberately **not** part of `pnpm dev`. It is a stdio server
meant to be spawned by an MCP client, so it has no use as a watcher, and for
a while its absent-token exit took portal-api and portal-web down with it on
every fresh clone (discussion #238). To work on it:

```bash
pnpm --filter @gratis-gis/portal-mcp dev
```

## Claude Desktop setup

Add this to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "gratis-gis": {
      "command": "node",
      "args": ["/absolute/path/to/gratis-gis/apps/portal-mcp/dist/index.js"],
      "env": {
        "GRATIS_GIS_BASE_URL": "https://your-portal.example",
        "GRATIS_GIS_TOKEN": "ggk_..."
      }
    }
  }
}
```

Restart Claude Desktop. The tools appear under the MCP server name in
the tool palette.

## Cursor setup

Edit your Cursor MCP settings to add the server with the same `command` /
`args` / `env` shape.

## Getting a portal API key

Use a personal portal API key (`ggk_...`), not a browser session JWT.
Session tokens expire in minutes and will break MCP mid-conversation.

1. Sign into the portal.
2. Open **Profile / API keys** (`/settings/api-keys`).
3. Mint a key. Choose read-only for Phase 1 only; leave read-only off if
   you need `run_tool` or `create_data_layer_from_geojson` (and set
   `GRATIS_MCP_ALLOW_WRITES=1`).
4. Copy the `ggk_...` secret once and set `GRATIS_GIS_TOKEN` to it.

Keys authenticate as `Authorization: Bearer <token>` against portal-api
the same way a JWT would; sharing and geo limits still apply as the key
owner. See `docs/auth-model.md` for storage and restrictions.

If `GRATIS_GIS_TOKEN` looks like a JWT (three dotted segments), the server
prints a warning at startup. On 401/403 responses it reminds you to mint
an API key.

## Why stdio transport

MCP clients spawn the server as a subprocess and pipe over stdin / stdout.
There is no port, no socket, no inbound network exposure to the user's
machine. The server is just a Node process that the MCP client owns.

## License

AGPL-3.0-or-later, same as the rest of GratisGIS.
