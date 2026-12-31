---
id: reference-ogc-services
title: Use your layers in QGIS and ArcGIS Pro (WMTS, WFS, WMS)
seoTitle: "Open and edit GratisGIS layers in QGIS or ArcGIS Pro with WMTS, WFS and WMS"
summary: Add a data layer or a map to desktop GIS as a WMTS, WFS or WMS service, and edit a layer in QGIS with WFS-T. Uses the same sharing rules as the rest of the portal.
category: reference
order: 47
complexity: intermediate
tags:
  - ogc
  - wms
  - wmts
  - wfs
  - qgis
  - arcgis-pro
related:
  - reference-api-keys
  - getting-started-qgis-stac
---

Any data layer you can read can be added to QGIS, ArcGIS Pro and other
desktop GIS programs as a map service (WMTS or WMS) or a feature service
(WFS). A map can be added as a WMS. Nothing is copied: the program asks
the portal each time, so people see what they are allowed to see and
nothing more. The same sharing rules, area limits and own-records rules
apply as in the portal itself.

## Addresses

Replace `your-portal.example` with your portal's address.

| What | Address |
| --- | --- |
| All your layers, WMTS | `https://your-portal.example/api/ogc/wmts` |
| All your layers, WFS | `https://your-portal.example/api/ogc/wfs` |
| All your layers, WMS | `https://your-portal.example/api/ogc/wms` |
| One data layer or map | `https://your-portal.example/api/ogc/items/<item id>/wfs` (or `wmts`, `wms`) |
| Public layers only, no sign-in | the same, starting `/api/public/ogc/` |

The public address lists only items shared with everyone, and it cannot
change anything.

## Sign in with an API key

The signed-in address needs a personal API key (see
[API keys](/help/reference/api-keys)). Most programs ask for a user name
and password. Type any user name, and paste the key as the password. The
key's owner decides what the program can see.

The signed-in service works on your portal's main address only, not on an
organization's own web address.

## Before you start

1. Make an API key (Profile, API keys). For viewing, leave **Read only**
   ticked. For editing, see the editing section below.
2. Open the layer's item page in the portal and copy its address from the
   browser. The long code in it is the **item id**. The addresses above
   with `items/<item id>` open just that layer or map. The addresses
   without it list everything the key's owner can read, which is easier
   to browse but slower to load when you have many items.
3. For a layer that is shared with everyone, you can skip the key and use
   the public address instead.

## QGIS, step by step

**Viewing a layer as features (WFS)**

1. **Layer, Add Layer, Add WFS / OGC API Features Layer**, then **New**.
2. Name the connection. Paste the WFS address in **URL**. Leave **Version**
   on **Auto-detect** (or choose 2.0).
3. Under **Authentication**, press the green plus to make a new
   configuration. Choose **Basic authentication**. Type any user name and
   paste the API key as the password. Save, and choose it.
4. **OK**, then **Connect**. Pick the layers you want and **Add**.

**Viewing a layer as a picture (WMS or WMTS)**

1. **Layer, Add Layer, Add WMS/WMTS Layer**, then **New**.
2. Paste the WMS or WMTS address in **URL** and choose the same Basic
   authentication configuration.
3. **OK**, **Connect**, pick the layers, and **Add**. WMTS draws tiles in
   Web Mercator (EPSG:3857) at the usual zoom levels, so it is the
   quickest way to put a large layer on a map. WMS can draw in other
   coordinate systems.

The WMTS list shows at most the 1,000 most recently updated data layers and
says so in its description when it is cut. Layers that are not listed still
work: use the address of the layer itself.

Layer names look like `gg:L<item id>__<layer>`. QGIS shows each layer's
title in the list; the name is only for programs. Click a feature with
the Identify tool and QGIS asks the portal for its attributes.

## ArcGIS Pro, step by step

1. **Insert, Connections, Server, New WMS Server** (or **New WMTS
   Server**, **New WFS Server**).
2. Paste the address in **Server URL**. Choose the version Pro offers
   (WMS 1.3.0 or 1.1.1, WFS 2.0).
3. Turn on authentication and type any user name. Paste the API key as the
   password. Pro only sends it after the portal asks, which it does.
4. **OK**. The new connection appears under **Servers** in the Catalog
   pane. Drag a layer onto the map. A WFS layer arrives as features you
   can symbolize, query and export; a WMS or WMTS layer arrives as a
   picture.

Pro can view these services. Editing a WFS from Pro is limited, so use
QGIS to edit. If Pro keeps asking for a password, the key was mistyped,
has expired, or belongs to someone who cannot read the layer.

## Editing in QGIS (WFS-T)

A WFS can be edited by programs that speak WFS-T, such as QGIS. The portal
accepts the standard transaction (insert, update and delete), in WFS 2.0.0
and in the WFS 1.0.0 and 1.1.0 forms that QGIS sends. It has not
yet been tried with QGIS itself, so treat editing as new: try it on a copy
of your layer first. In QGIS, turn on editing, change, add or delete
features, and save. The whole saved session is applied all or nothing.

- Make a **separate API key without the read-only option**, with an
  expiry date, for editing.
- Every rule of the portal applies to a saved edit: field checks, the
  records you may change, edit windows, locks and the change history.
  Deleting a record also deletes the related records under it, as in the
  portal.
- One saved edit covers one data layer item. If it is refused, nothing is
  changed, and QGIS shows the reason.
- Removing a geometry from a feature is not supported, and is refused.
- Editing is by feature id only. Changing many records with a filter is
  not available; use a calculated field in the portal for that.

## What a map as a WMS shows

A map offers its data layers, drawn with the map's own colors for single
color, unique values and class breaks, its filter and its opacity. Not
drawn: icons (shown as circles), labels, time filters, and layers that
come from outside the portal. A layer with a filter the service cannot
express, a time range or an area clip is left out of the list, because
drawing it would show more than the map does.
Layers the map hides from you, or limits to view only, behave the same
here: hidden ones are absent, and view-only ones cannot be queried.

## If something does not work

- **A sign-in prompt keeps coming back.** The key is wrong, expired, or
  revoked. Make a new one. The password box takes the key, not your
  account password.
- **The layer list is empty.** The key's owner cannot read any data layer.
  Open the layer in the portal with the same account to check.
- **A layer is missing from a map's list.** The map hides it from you, or
  it comes from outside the portal. See above.
- **Nothing connects on an organization's own address.** Use the portal's
  main address for signed-in services.
- **"Too large" or "too many layers".** Zoom in, or ask for fewer
  layers at once. Public requests allow smaller images (2048 pixels a
  side, 4 layers) than signed-in ones (4096 pixels, 10 layers).

## Limits

- Map images are limited in size, and public requests are limited
  further. Ask for a smaller area when a request is refused as too large.
- The `EXCEPTIONS=BLANK` and `INIMAGE` options of WMS are not supported;
  errors come back as XML.
- WFS speaks version 2.0.0 and answers in GML 3.2 or GeoJSON
  (`outputFormat=application/json`). The public address reads only, and is
  limited to 60 requests a minute.
- Features come back a page at a time. QGIS and Pro follow the pages on
  their own.
