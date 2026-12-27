# WMTS, WMS and WFS services

The portal publishes data layers as classic OGC services so QGIS,
ArcGIS Pro, GDAL and similar tools can use them. Nothing is copied: each
request runs through the same sharing, area-limit and own-records checks
as the portal. The code is in `apps/portal-api/src/ogc-services/`. The
design and its review are in `plan/ogc-services-design.md`. The user
guide is the help page "Use your layers in QGIS and ArcGIS Pro".

## Endpoints

Signed-in services live under `/api/ogc`, public ones under
`/api/public/ogc`. Each exists for every layer the caller can read, and
for one item.

| Service | All layers | One item |
| --- | --- | --- |
| WMTS 1.0.0 | `/api/ogc/wmts` | `/api/ogc/items/<id>/wmts` |
| WFS 2.0.0 | `/api/ogc/wfs` | `/api/ogc/items/<id>/wfs` |
| WMS 1.3.0 and 1.1.1 | `/api/ogc/wms` | `/api/ogc/items/<id>/wms` |

- WMTS also serves RESTful tiles at `.../wmts/tile/<layer>/<style>/WebMercatorQuad/<z>/<row>/<col>.png` and a capabilities document at `.../wmts/1.0.0/WMTSCapabilities.xml`. One tile matrix set is published, WebMercatorQuad (EPSG:3857, 256 px, zoom 0 to 22).
- The WMTS capabilities list shows at most the 1,000 most recently updated data layers, and says so in its description when it is cut. Tiles of the other layers still work: use the per-item address.
- WFS answers GML 3.2 or GeoJSON, reads by GET, and takes WFS-T transactions by POST on the signed-in route only. The public route is GET only.
- WMS offers GetCapabilities, GetMap, GetFeatureInfo (`text/plain`, `text/html`, `application/json`) and GetLegendGraphic. An item id that is a map is served as a WMS of that map's data layers.
- Layer names are `gg:L<item id>__<layer key>`. The plain collection id is accepted on input.

## Auth and sharing

- Signed-in routes accept a personal API key as a Bearer token or as the HTTP Basic password (any user name). Basic is read on these routes only, and only for `ggk_` keys. Unauthenticated requests get a `WWW-Authenticate: Basic` challenge so ArcGIS Pro and GDAL offer the key.
- Organization custom domains refuse every Authorization header, so signed-in services must use the portal's main address. No Basic challenge is sent there.
- The public routes list only items shared with everyone, clipped to the public tier, rate limited per client address, and use smaller image limits (2048 px a side, 4 layers, 5000 features a layer, against 4096 px, 10 layers, 10000).
- Public rate limits: WFS 60 requests a minute, WMS 120 a minute, WMTS tiles the shared tile limit (4000 a minute). WMTS capabilities use the portal's general limit.
- WFS-T needs a key without the Read only option. An edit goes through the same edit path as the field apps, so field checks, edit windows, locks, area limits and history all apply. A transaction touches one data layer item and is applied all or nothing. Update and Delete take feature ids only (no bulk filters).
- Request bodies reject DOCTYPE and entity declarations before they are parsed.

## Rendering

Tiles and maps are drawn by a pool of worker threads, not the request thread, so a heavy request returns 503 rather than starving the portal. Map WMS layers use the map's single color, unique value and class break styling, its filter and opacity. Icons, labels and time filters are not drawn.

## Checking by hand

```
curl -u "any:$GG_KEY" 'https://portal.example/api/ogc/wfs?service=WFS&request=GetCapabilities'
curl -u "any:$GG_KEY" 'https://portal.example/api/ogc/wms?service=WMS&version=1.3.0&request=GetCapabilities'
curl 'https://portal.example/api/public/ogc/wmts?service=WMTS&request=GetCapabilities'
```

For a full check, add each service to QGIS and ArcGIS Pro as the help
page describes, and run an insert, an attribute update, a geometry update
and a delete through WFS-T on a copy of a layer. The OGC TEAM Engine
conformance suite can be run through Docker as a non-blocking test.
