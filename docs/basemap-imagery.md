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
licensee, and an operator of a hosted install is not reselling anything.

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
- Offline basemap downloads of keyed imagery. This has not been tested,
  and providers restrict bulk downloads, so check the provider's terms
  first.
