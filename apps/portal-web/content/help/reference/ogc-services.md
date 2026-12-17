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

## QGIS

1. **Layer, Add Layer, Add WFS Layer** (or WMS/WMTS), then **New**.
2. Paste the address. Under **Authentication**, add a **Basic** entry with
   any user name and the key as the password.
3. **Connect**, pick the layers, and **Add**.

Layer names look like `gg:L<item id>__<layer>` for data layers. Use the
layer's title in the list; the name is only for programs.

## ArcGIS Pro

**Insert, Connections, Server, New WMS Server** (or WMTS, WFS). Paste the
address and choose Basic authentication with the key as the password.
Pro can view these services. Editing a WFS from Pro is limited, so use
QGIS to edit.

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

## Limits

- Map images are limited in size, and public requests are limited
  further. Ask for a smaller area when a request is refused as too large.
- The `EXCEPTIONS=BLANK` and `INIMAGE` options of WMS are not supported;
  errors come back as XML.
- Features come back a page at a time. QGIS and Pro follow the pages on
  their own.
