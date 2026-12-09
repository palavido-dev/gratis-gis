---
id: reference-mcp-server
title: MCP server
seoTitle: "MCP server: connect AI clients to your GIS portal"
summary: "A Model Context Protocol server that lets AI clients read your portal and, with a write-capable API key, run tools or create data layers from GeoJSON."
category: reference
order: 50
complexity: advanced
tags:
  - mcp
  - integration
  - api
related:
  - reference-item-types
  - reference-api-keys
  - reference-api
---

The GratisGIS MCP server lets compatible AI clients (desktop
assistants and code editors that speak the Model Context
Protocol) talk to your portal over plain HTTPS. The server is a
small standalone Node program that runs on the user's machine.

This is a power-user feature. Most viewers and contributors
will never need it. It's documented here for anyone who wants
to plug their portal into an MCP-compatible tool.

## What the MCP server can do

Read tools (safe with a read-only API key; `search_catalog`
works even without a key):

- **list_items**: browse the items the caller can read,
  filtered by item type, free text, bounding box, or "mine".
  The answer says how many items match in total and where the
  next page starts, so the AI client can tell a full list from
  a partial one.
- **get_item**: metadata for a single item by id. By default
  the item's data is summarised rather than dumped; the client
  can ask for the whole thing.
- **read_layer_features**: the first features of a data layer
  as GeoJSON, capped per call (100 by default) so a large layer
  doesn't fill the model's context window.
- **describe_layer**: what a data layer holds: its fields and
  their types, allowed values, how many features you can see,
  and its extent. The AI client calls this before asking
  questions of a layer, so it uses real field names.
- **query_features**: rows from a layer, filtered by field
  values, area, or text, and sorted. Short by default (50 rows,
  no shapes); the answer says when there are more and how many.
- **aggregate_features**: counts, totals, averages, smallest and
  largest, grouped by a field if you like. "How many parcels
  over 5 acres in Elkins?" is one call, computed by the portal
  without sending the rows.
- **find_features**: find a feature by a name or id, anywhere
  in the layer.
- **get_feature**: one feature in full, with its related records.
- **describe_map**: which layers a saved map draws, from which
  data, with which filters.
- **geocode**: turn an address or place name into a point,
  using the portal's own geocoder.
- **isochrone**: the area you can reach from a point in a given
  number of minutes by car, bike or on foot, when the portal
  has travel time set up.
- **whats_here**: what is at a place, across many layers in one
  question. Give a point and a distance, a shape, or a travel
  time, and a map (or a list of layers), and it counts what is
  inside for each layer. With a read-only API key it answers as
  a public visitor would, so only public layers are counted.
- **list_tools_for_layer**: the saved portal tools that can run
  on a given layer, so the AI client can pick one for **run_tool**.
- **search_catalog**: search the portal's **public** OGC API
  Records catalog (`/api/public/ogc/collections/catalog/items`)
  by free text, item type, and optional bounding box. Returns
  only public items; private or org-shared items still need
  **list_items** with an API key. Caps: default 25 records
  (max 100); bbox area at most about 100 square degrees.
- **query_osm**: OpenStreetMap features for a required
  bounding box, via the portal's Overpass path. Pass iD
  preset ids (for example gas stations) or a relational
  "near" query. The area must stay within about one square
  degree, and results are capped (default 1000, max 5000)
  so continent-scale or unbounded queries are refused.

Write tools (off by default; need `GRATIS_MCP_ALLOW_WRITES=1`
in the server's environment and a key without the read-only
flag):

- **run_tool**: run an existing portal tool item by id with
  the same inputs the browser uses.
- **save_osm_query_as_layer**: run an OpenStreetMap query on
  the portal and keep the result as a new private data layer,
  without the AI client having to pass the features back in.
  Same area and size limits as **query_osm**.
- **create_data_layer_from_geojson**: create a private data
  layer from a GeoJSON FeatureCollection (thin facade over
  item create plus feature append). Sharing it with the org
  or the public is refused unless the operator sets
  `GRATIS_MCP_MAX_ACCESS` to `org` or `public`.

Feature attributes, item descriptions and OSM tags are
written by other people, and an AI client reading them can be
steered by text inside them. The server marks every such
result as untrusted data and keeps write tools off unless you
turn them on. A read-only key remains the safest setup.

Every answer is worked out by the portal for the person whose
key it is, so a geographic limit or a "see only your own rows"
share applies to the counts and totals too. Provider keys for
imagery basemaps are never sent to the AI client.

Anything the bearer token can't do via the regular HTTP API,
the MCP server can't do either.

## How it runs

The MCP server is a Node.js script under `apps/portal-mcp/`
in the GratisGIS repo. It speaks the standard MCP stdio
transport: the client (your AI tool) spawns it as a
subprocess and talks to it over stdin / stdout. There's no
port to open, no socket to expose, and no inbound network
access required on your machine.

Every request the MCP server makes against your portal is a
normal authenticated HTTPS call, gated by the same permission
checks any other client gets.

## Setup

1. Clone the GratisGIS repo on the machine running the MCP
   client.
2. From the repo root: `cd apps/portal-mcp && npm install &&
   npm run build`.
3. Configure your MCP client to spawn the built binary,
   passing two environment variables:
   - `GRATIS_GIS_BASE_URL`: the URL of your portal API
     (typically the same domain your portal-web is served
     from, e.g. `https://demo.gratisgis.org`).
   - `GRATIS_GIS_TOKEN`: a portal API key (`ggk_...` from
     Profile / API keys). Prefer an API key over a session
     JWT; JWTs expire quickly and are the wrong shape for a
     long-lived client config.
4. Restart the MCP client. The tools should appear in its
   tool palette under the server name you configured.

## Getting a token

Open **Profile**, then **API keys**, and create one named for
this client, for example `claude desktop`. Copy it into the
`GRATIS_GIS_TOKEN` environment variable in your MCP client
config.

- **Read only** if the client should only browse and inspect.
  Then no prompt can change your data through this connection.
- Leave read-only off only when you intentionally want
  `run_tool` or `create_data_layer_from_geojson`, and also set
  `GRATIS_MCP_ALLOW_WRITES=1` in the MCP client config.

The key acts as the account that created it and keeps working
until it expires or you revoke it. See
[API keys](/help/reference/api-keys) for the details.

Earlier versions of this page told you to copy a session token
out of DevTools. That token expired within minutes and is no
longer the right approach.

## What an AI client can actually do with this

A few realistic prompts that work today, given a connected
portal:

- "What data layers do I have access to?"
- "How many parcels over 5 acres are in Elkins, and what is
  their total area?"
- "Which three owners hold the most acres in the `parcels`
  layer?"
- "Find the parcel owned by Smith and tell me its zone."
- "Find all maps in my portal with `flood` in the title."
- "Search the public catalog for flood maps near Charleston."
- "Query OSM for gas stations inside this downtown bbox."
- With a write-capable key: "Create a private layer from this
  GeoJSON of survey points."

The AI client decides how to use the tools; the MCP server
just exposes the contracts.

## Privacy and audit

Every call the MCP server makes is logged by your portal-api
exactly the same way a browser request is. Audit logs,
sharing checks, geographic clips, and time-bounded scopes all
still apply. The MCP server is a thin facade; it doesn't
bypass any portal rules.

## Related

- [Item types](/help/reference/item-types) for what you can ask
  list_items to filter by.
- [API keys](/help/reference/api-keys) for minting and revoking keys.
- [HTTP API](/help/reference/api) for the public OGC Records catalog
  mount that `search_catalog` calls.
