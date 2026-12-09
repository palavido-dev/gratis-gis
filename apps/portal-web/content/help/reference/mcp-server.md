---
id: reference-mcp-server
title: MCP server
seoTitle: "MCP server: connect AI clients to your GIS portal"
summary: "Connect Claude, ChatGPT or another AI client to your portal: read your data with the same access you have, from a pasted address or a local server."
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

GratisGIS can be connected to AI clients that speak the Model
Context Protocol, in two ways:

- **Connect from Claude or ChatGPT**: paste your portal's
  connector address into the assistant, sign in and approve. No
  software to install and no key to copy. Read only.
- **Run the local server**: a small Node program on your own
  machine that desktop assistants and code editors start. Uses an
  API key, and can be given write tools.

Both give the assistant the same tools and the same limits you
have.

This is a power-user feature. Most viewers and contributors
will never need it. It's documented here for anyone who wants
to plug their portal into an MCP-compatible tool.

## Connect from Claude or ChatGPT

This is the easy way. It needs nothing installed.

1. **An organization admin turns it on once.** Open
   **Admin**, then **AI**, and tick **Allow people
   here to connect AI assistants (read only)**. It is off until
   an admin does this. Each organization decides for itself;
   nothing is on by default.
   Turning it off again ends every connection at once.
2. **Copy your portal's connector address.** On the same
   page (or under **Profile**, **Connected apps**), press the
   copy button next to the address. It looks like `https://your-portal-address/mcp`. Paste it exactly as
   shown: the assistant checks that the address you typed is the
   one the portal reports.
3. **Add it in the assistant.** In Claude or ChatGPT, add a
   custom connector and paste the address.
4. **Sign in and approve.** The assistant opens your portal in a
   browser tab. Sign in the usual way, check the name of the
   assistant on the approval screen, and approve. You get a
   notice that an assistant was connected.

If Claude says it "couldn't find an MCP server at this URL", the
most likely reason is that assistant connections are still off
for your organization (step 1). The portal gives an off
organization no answer at all on that address, so the assistant
cannot tell it from a wrong address. Ask an admin to turn it on,
then add the connector again.

What the assistant can do:

- It acts as you and sees what you see. Sharing, geographic
  limits and "see only your own rows" all apply, to counts and
  totals too.
- It can **read only**. It cannot create, change or delete
  anything.
- It has the read tools listed below, but not the write tools
  (**run_tool**, **save_osm_query_as_layer**,
  **create_data_layer_from_geojson**), which only the local
  server can offer. **search_catalog** covers the public catalog
  only; the assistant uses **list_items** for what is inside your
  organization.
- **whats_here** keeps the shape you give it for a few hours so
  the layers can be counted against it. It stores nothing else
  and reads no data by itself.
- Provider keys for imagery basemaps are never sent to it.

Managing connections:

- **Profile, Connected apps** lists your connections with the
  assistant's name, when it last used the portal and a
  **Disconnect** button. Disconnecting one stops it at once.
- Admins see everyone's connections under **Admin, AI** and can
  disconnect any of them.
- A connection stops working on its own if you are disabled or
  removed, or if an admin turns assistant connections off.
  Guests cannot connect an assistant.
- A connection is tied to the one address it was made at. If
  your organization uses its own domain, use the connector
  address shown on that domain. If the domain is removed, its
  connections end with it.
- Access tokens last an hour and renew themselves. You are
  asked to approve again only if the connection was ended.

Running your own portal: the address a person pastes has to
reach the portal's API. The Caddy files shipped in `infra/`
already send `/mcp` and the two `/.well-known/oauth-*` paths to
it. If you put a different proxy in front, add the same routes
(`/mcp` goes to `/api/mcp`). Set `PORTAL_BASE_URL` to the public
address of the portal, because the connector address is built
from it.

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
  inside for each layer, with the same access limits you have.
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

## Setup of the local server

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
