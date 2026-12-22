---
id: android-map
title: The map
seoTitle: "The map screen in the GratisGIS Field Android app"
summary: The header, the thumb stack of buttons, layers and basemap, feature details, the Saved today list and the left-handed setting.
category: android
order: 5
complexity: basic
tags:
  - field
  - android
  - map
  - beta
related:
  - android-adding-features
  - android-edit-and-navigate
---

![The map screen with header, GPS pill and thumb stack](/help/android/map-gps-pill-band.png)

## The header

The back arrow returns to Collections. The collection's name sits in
the middle and opens a list of collections to switch between. At the right are the **Offline** mark when there is no
connection, a chip counting edits that are waiting (for example
"3 queued", or "Sync 3" when you are online), a red chip for edits the
portal refused, and **More**. On a narrow phone the chips shrink to an
icon and a number.

The chip shows only when something is waiting. Tap it to open the
[Outbox](/help/android/outbox).

## The thumb stack

The three main buttons are stacked at the bottom right (as in the
picture above), under the thumb that holds the phone:

- **Layers** opens the layer list and, with a second tab, the basemap choice.
- **My location** centres the map on you.
- **Add feature** starts a new point, line or polygon.

**Reset bearing** turns the map back to north-up.
Zoom with a pinch. When a screen reader such as TalkBack is on, plus
and minus zoom buttons appear as well.

**Left-handed:** turn on **Left-handed controls** in Account to put the
stack at the bottom left.

![Thumb stack on the left-hand side](/help/android/map-thumb-stack-left.png)

## Layers and basemap

![The Layers sheet](/help/android/map-layers-sheet.png)

The **Layers** sheet lists the collection's layers. Switch each on or
off with its toggle, or tap a name to zoom to it. A layer that is
switched off draws nothing, but its features are still on the phone.

When your organization offers more than one basemap, the sheet has two
tabs: **Layers** (the one it opens on) and **Basemaps**. Tap **Basemaps**
to see each background map as a card with a small picture and its name,
and tap a card to switch to it. The one in use has a ring and a tick.
The pictures are kept on the phone after the first time, so the cards
still show when there is no signal; a basemap that has never been loaded
shows a plain tile until it is. The choice lasts for that visit to the
map.

![A layer switched off](/help/android/map-layer-off.png)

## Feature details

Tap a feature to open its details: the attributes, coordinates, photo
count and what you can do with it. A **Queued** mark means the change
has not been sent yet and uploads when there is signal.

![Feature details sheet](/help/android/feature-details.png)

From here you can **Edit**, **Move**, **Navigate** and **Delete**. See
[Edit, move, delete and navigate](/help/android/edit-and-navigate).

## More

![The More sheet](/help/android/map-more-sheet.png)

- **Collection page, updates and drafts**: back to the collection's
  page to update the download or resume a draft.
- **Saved today**: what this phone saved today.
- **Outbox**: the queue of edits waiting to send.
- **Hands-free voice points**: drop points by saying "point". See
  [Voice capture](/help/android/voice-capture).
- **Trace a network**: shown when the collection has a utility network. See
  [Trace a network](/help/android/tracing).
- **Location and instruments**: GPS details and receivers. See
  [GPS, receivers and track logs](/help/android/gps-and-receivers).

## Saved today

![Saved today list](/help/android/map-recent.png)

A list of what you added, edited or deleted on this phone today, each
marked **Waiting**, **Sending**, **Uploading photos**, **Sent** or
**Needs attention**. **Show on map** jumps to it. A sent point stays on
the map and can be opened.

## When there is no basemap or no connection

![Map with offline data and no basemap](/help/android/map-no-basemap.png)

If you are offline outside an offline area, the layers still draw over
a plain background. A collection you have not downloaded draws from the
portal and says "Not downloaded", so it needs a connection.

![Collection opened online only](/help/android/map-online-only.png)
