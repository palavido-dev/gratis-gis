---
id: coming-from-arcgis-overview
title: Coming from ArcGIS Online
seoTitle: "Moving from ArcGIS Online to an open source GIS portal"
summary: Orientation for ArcGIS Online users. Forms, field collection and the portal are ready for real work. It is not a full ArcGIS Online replacement.
category: getting-started/coming-from-arcgis
order: 0
complexity: basic
tags:
  - migration
  - arcgis-online
  - terminology
related:
  - coming-from-arcgis-terminology
  - coming-from-arcgis-sharing
  - coming-from-arcgis-feature-service
  - coming-from-arcgis-web-map
  - coming-from-arcgis-field-maps
  - coming-from-arcgis-analysis
---

GratisGIS is a self-hosted portal, native iPhone and Android field apps, and a QGIS plugin
for teams that want data custody and want out of ArcGIS Online seat
licenses. It is not a full ArcGIS Online replacement. Forms, field
collection and the portal are ready for real work, with no seat
fees. The app builder is smaller than Experience Builder, and
nothing moves over as is: web maps, layers and Field Maps setups
import, XLSForm surveys bring their questions but not their logic,
and apps are rebuilt.

Sign-in works with Microsoft Entra, Google and other OpenID Connect
providers. Roles can come from provider groups, when the provider sends
them and an admin turns it on (Google sends none). Entra groups can be
picked by name. People disabled at Microsoft are cut off at the next
provider check, which is off by default. SAML is not supported, and
accounts are not synced from the provider; admins can invite people
ahead of time.

If you are coming from ArcGIS Online, some of the daily work will
feel familiar. You create items. Items have an owner and sharing
tiers. Maps reference layers. Forms collect features. Web apps can
start from a dashboard layout. The names differ, and several Esri
products do not have a matching surface here.

What's different:

- **Vocabulary.** We deliberately don't use Esri's specific words
 when there's a clearer English equivalent. "Data layer" instead
 of "feature service." "Map" instead of "web map." "Contributor"
 instead of "publisher." See **Terminology map** for the full
 list.
- **Hosting.** GratisGIS is self-hosted. You own the hardware,
 the data, and the license terms. No commercial license fees,
 no per-credit metering for things like geocoding or routing
 (you bring your own geocoder or use Nominatim).
- **The shape of the data model.** Items, sharing, and dependencies
 work the same way. Underneath, GratisGIS stores everything as a
 bitemporal observation log; you'll see hints of that in the
 **As of** time slider and the per-feature history view, but the
 day-to-day editor experience is the standard "edit a feature,
 hit save" loop.

## What's here

The pages in this section walk through the most common
"how do I do the AGO thing" questions:

- [Terminology map](/help/coming-from-arcgis/terminology). Which
  AGO term maps to which GratisGIS term. Print this and keep it next
  to your monitor for week one.
- [Sharing and roles](/help/coming-from-arcgis/sharing-and-roles).
  Roles, user types, groups and sharing levels.
- [Feature service to data layer](/help/coming-from-arcgis/feature-service-to-data-layer).
  Moving a layer's content (or just its schema and symbology) over.
- [Web map to map](/help/coming-from-arcgis/web-map-to-map).
  Importing an AGO web map JSON.
- [Field Maps to data collection](/help/coming-from-arcgis/field-maps-to-data-collection).
  Offline field collection with the field app.
- [Survey123 to form](/help/coming-from-arcgis/survey123-to-form).
  Importing an XLSForm.
- [Arcade to expressions](/help/coming-from-arcgis/arcade-to-expressions).
  Translating common Arcade patterns.
- [App builders comparison](/help/coming-from-arcgis/app-builder-comparison).
  Where Experience Builder, Web AppBuilder, and Dashboard Designer
  concepts land here.
- [Analysis tools compared](/help/coming-from-arcgis/analysis-tools).
  Which step does the job of Buffer, Dissolve, Spatial Join and the
  rest.

## What's NOT here

- **Wholesale "migrate my org" tooling.** There's no one-button
 import that brings every item from an AGO org into GratisGIS.
 The format mismatches and sharing-model differences make a
 fully automated path more dangerous than helpful. The pages
 here cover the per-item moves; do them deliberately.
- **Hybrid mode.** GratisGIS can reference an external AGO
 service as an **ArcGIS service** item (the data stays on AGO,
 you proxy through). That's a real ongoing pattern, not a
 migration step. See [ArcGIS service](/help/items/arcgis-service).
