---
id: android-overview
title: Android field app (beta)
seoTitle: "GratisGIS Field: the Android app for offline data collection"
summary: What the GratisGIS Field Android app does, what is still missing, and how to read these pages. The app is in beta.
category: android
order: 1
complexity: basic
tags:
  - field
  - android
  - beta
  - offline
related:
  - items-field-app-android
  - items-data-collection
---

**GratisGIS Field is in beta.** It collects and edits data on an Android
phone or tablet, with or without a signal, against your own GratisGIS
portal. It has only been tested around the author's own neighborhood, and not
every part of it has been tried. Expect rough edges, and please report what you find (see
[Settings, limits and feedback](/help/android/settings-and-feedback)).

The same collections also open in the browser-based field app, which
works on computers, and in the GratisGIS Field app for iPhone and iPad,
which is in the App Store. The Android app is for people who want
a native app: the camera, GPS and file storage are used directly, and
a downloaded collection stays on the phone until you remove it.

## What it does

- **Offline collections.** Download a data collection once, then work
  with no signal. See [Collections and offline use](/help/android/collections).
- **A map of your layers**, with the basemap, layer list, feature
  details and your own position. See [The map](/help/android/map).
- **Points, lines and polygons**, placed at your GPS position or at a
  crosshair, with optional position averaging, snapping and streaming
  capture that drops vertices as you walk. See
  [Adding features](/help/android/adding-features).
- **Forms.** The form you designed in the portal, with photos from the
  camera or gallery, audio, barcodes, signatures and repeating groups.
  See [Forms and photos](/help/android/forms).
- **Editing, moving and deleting** features, and **Navigate**, which
  points you to a feature with a live distance and arrow. See
  [Edit, move, delete and navigate](/help/android/edit-and-navigate).
- **The Outbox.** Everything you collect is saved on the phone first and
  sent when there is a connection, with conflicts shown for you to
  decide. See [The Outbox and syncing](/help/android/outbox).
- **Voice capture.** Say answers into a form and watch them fill in, or run
  a hands-free session that drops points at your position. See
  [Voice capture](/help/android/voice-capture).
- **Trace a network.** On a collection with a utility network, find the
  valves to close, what is connected, or what is upstream or downstream. See
  [Trace a network](/help/android/tracing).
- **GPS details**, an external receiver option and a track log. See
  [GPS, receivers and track logs](/help/android/gps-and-receivers).

## What it does not do yet

- It is **Android only**. There is no Windows version. iPhone and iPad
  users can install GratisGIS Field from the App Store. The browser-based
  field app does not keep drafts yet, so finish a record before leaving
  the page or reloading it.
- It is **not on Google Play**. You install a signed file from the
  GitHub releases page. See [Install the Android field app](/help/items/field-app-android).
- A collection with no map opens on a start screen instead of a map.
  It can collect into tables and into point layers. A line or polygon
  layer needs a map to draw on, so use the map for those. See
  [Collections with no map](/help/android/collections#collections-with-no-map).
- A few form questions cannot be answered on the phone yet. They say
  "Fill this question on the web".
- Several people sharing one offline copy and seeing each other's
  changes without a connection is not built.

## Before you start

You need an Android phone or tablet (Android 9 or newer), a portal
address reachable over HTTPS, an account on that portal, and a data
collection shared with you. The person who runs the portal sets up the
collection: see [Data collection](/help/items/data-collection).
