# Worldwide imagery basemaps

The built-in Satellite basemap is USGS imagery and covers the United
States only, so it is named "Satellite (US only)". For imagery anywhere
else, an organization adds a basemap from a provider, using a key from
its own account with that provider.

## Adding one

1. Create a new item, type Basemap (or open an existing basemap).
2. Under "Worldwide imagery from a provider", pick MapTiler Satellite,
   MapTiler Hybrid or Esri World Imagery. The tile address and the credit the provider asks
   for are filled in.
3. Paste the key from your own account with the provider and save.

Hybrid means satellite imagery with road and place names on top.

## Why each organization brings its own key

GratisGIS ships no provider keys. Imagery providers license their tiles
to the account holder, and several forbid sharing one account or key
across separate companies (Stadia Maps) or reselling without a custom
plan (MapTiler). A key per organization keeps each organization the
licensee.

Terms were checked on 2026-11-29 and change. Read the provider's terms
before turning one on, and check the attribution text they require:

| Provider | Terms | Note |
| --- | --- | --- |
| MapTiler | https://www.maptiler.com/terms/cloud/ | The free plan is non-commercial. A server-side tile cache or proxy is not allowed without written approval. |
| Esri World Imagery | https://location.arcgis.com/help/licensing-and-attribution/ | Needs an ArcGIS Location Platform key. Confirm with Esri that World Imagery is covered for your use. |

## How the key is kept

- The key is stored encrypted with the other stored credentials
  (`CREDENTIAL_ENCRYPTION_KEY`, rotated with the rest). It is not part
  of the basemap's data, so it is not in exports, copies or backups of
  item data.
- The basemap stores a `{key}` placeholder. The API fills the key into
  a response-only copy for members of the owning organization, and for
  anyone when the basemap is public. An organization that was only
  shared the basemap gets the placeholder and no key.
- Pointing the basemap at a different host removes the stored key, and
  only the owner or an org admin can do it.
- Providers read the key from the tile address, so a browser that draws
  the map can see it. Restrict the key to your site's address at the
  provider. In a public map, anyone can see it.

## Not included

- Mapbox. Mapbox requires its logo on any map that uses its imagery,
  plus linked attribution text. The logo is a file from Mapbox's press
  page, so the Mapbox presets are left out until it is added to the app
  with a control that shows it.
- Google tiles. Google's terms do not allow them outside its own APIs.
- Offline downloads of keyed imagery (MapTiler, Esri). Providers restrict
  bulk downloads, so these stay online only. See the next section.

## Saving imagery for offline use

The owner of a field collection can add imagery to an offline area. In
the Add area form, tick the basemaps to save next to the streets map.
Each one is built as its own file, with a size shown before you start.
Phones download imagery from the Offline areas screen, one basemap at a
time, because the files are large (several times the size of streets).

Which basemaps can be saved:

- Allowed: USGS Satellite (US federal public domain), and tiles served
  by the portal itself (for example a tile cache you uploaded).
- Allowed when the owner confirms: any other plain tile basemap. Tick
  "Allow saving these tiles offline" on the basemap, but only when the
  provider's terms permit downloads, for example your own cache or a
  licence that allows it.
- Never: OpenStreetMap and Carto (their terms forbid bulk download), keyed
  providers, and style or WMS basemaps.

For licensed imagery such as Nearmap, build your own tile cache at the
zoom levels you need, upload it as a hosted tile file, and use that
basemap. The portal then never contacts the provider.
