---
id: android-collections
title: Collections and offline use
seoTitle: "Download collections and offline maps in the GratisGIS Field app"
summary: The Collections home, downloading and updating data, offline map areas, freeing space, and what the status marks mean.
category: android
order: 4
complexity: basic
tags:
  - field
  - android
  - offline
  - beta
related:
  - android-first-collection
  - android-outbox
---

**Collections** is the home screen of the app. Every data collection
shared with you is a card, with a thumbnail, a status mark and a
**Manage** chip.

## Status on a card

- **On device**: the data is downloaded. You can add and edit with no
  signal.
- **Not on device**: you can open it on the map to look, drawn from
  the portal, but only with a connection. You cannot add features until
  you download it.
- **N edits to send**: a chip that appears when this collection has
  edits waiting in the Outbox. Tap it to open the Outbox. It is amber
  when something needs you, otherwise blue, and hidden when nothing is
  waiting.

![A collection card with the edits to send chip](/help/android/cards-unsent-chip.png)

If the portal cannot be reached, the app shows the copies already on
the phone and says so.

## Collections with no map

A collection made of forms and layers, with no map, opens on a start
screen. If its layers are not on the phone yet, tap **Start without
downloading** to fetch just the forms (no records, no map). Once they
are on the phone the button goes away and each layer you can add to is
listed, or a single **New survey** button when there is only one.

A target can be a table or a point layer. Picking a point layer opens
its form, and the form's **Location** question places the point: type
the latitude and longitude, or tap **Use my location**. The question is
required, so a record cannot be sent without a place. A point taken with
**Use my location** follows the collection's GPS accuracy rule: a fix
looser than the requirement asks first, and if you capture it anyway the
record is flagged for review. Typed coordinates count as placed by hand.
Lines and polygons
cannot be placed this way; they need the map.

## Download and update

Open a card, then:

- **Download for offline use** fetches the layers, features, forms and
  pick lists.
- **Update the offline copy** later fetches only what changed since the
  last update.

Update before you go out and again when you are back, so you work on
current data. Your own unsent edits are not lost by an update.

A layer with a very large number of features comes only inside the
collection's offline map areas. A table (a layer with no shape, such as
a form's records or a feature's related records) always comes whole,
because an area cannot pick out rows that have no place. A table with
tens of thousands of rows makes the download that much bigger.

## Offline map areas

The data works offline once downloaded. Basemap pictures need
**offline areas**: map extents an admin draws on the portal, at set
zoom levels. Without one, layers still draw offline but the basemap is
empty ("No basemap here").

![Offline areas list showing a ready area](/help/android/offline-areas-ready.png)

On a collection's page tap **Offline areas**. Each area shows its
zoom range and one of:

- **Ready**: downloaded and current.
- **Update available**: the admin changed it. Tap **Update**.
- **Not on this device**: tap **Download**.
- **Preparing** or **Failed**: the portal is still building it, or
  could not. Try again later.

You can leave the screen while an area downloads; it carries on while
the app is open. The screen shows free space on the phone, so check
before downloading a large area. **Delete** removes an area from the
phone only. New areas show up after a refresh. The app does not draw
areas itself; an admin does that on the portal.

## Remove a collection from the phone

**Remove from device** on the collection's page deletes the downloaded
features, offline map areas and photos for that collection. It stays on
the portal, and you can download it again. The confirmation tells you
how much space it frees. If edits, drafts or photos have not been sent,
it warns you and asks a second time, because they cannot be recovered.

![Remove from this device confirmation](/help/android/collection-remove.png)

If the collection has a saved utility network, the confirmation also asks
whether to remove it. It is taken along by default. If another downloaded
collection uses the same network, it stays and the app says so.

## Drafts

A form you started and left shows under **Drafts** on the collection's
page. A draft chip on the collection's card jumps straight there. Tap one to carry on, or **Discard** it. See
[Forms and photos](/help/android/forms).

## Storage

**Account** shows how much storage the app uses, split into offline
maps, data and forms, and waiting to send, per collection. See
[Settings, limits and feedback](/help/android/settings-and-feedback).
