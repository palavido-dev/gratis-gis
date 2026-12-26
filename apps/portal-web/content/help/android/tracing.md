---
id: android-tracing
title: Trace a network
seoTitle: "Trace a water, sewer or storm network in the GratisGIS Field app"
summary: Find the valves to close, what is connected, and what is upstream or downstream, from the map in the Android or iPhone app. Works offline from a copy saved on the phone.
category: android
order: 13
complexity: basic
tags:
  - field
  - android
  - ios
  - network
  - trace
  - valves
related:
  - items-network
  - android-map
  - android-collections
  - android-edit-and-navigate
---

On a collection that has a utility network linked to it, the map can trace that
network. Tap a pipe and the app tells you which valves to close to shut it off,
or what else is connected to it. It works the same way in the Android and the
iPhone app.

## Before you start

Tracing needs Android app 1.3 or later. The iPhone version in the App Store
(1.0.1) does not have it yet.

The person who runs the portal sets this up. The portal has to be on a release
that includes Network items. Releases before 2.6.0 do not, and with
one of those the apps show no tracing. They create a
[Network](/help/items/network) item, then pick it under **Utility network** in the
collection's settings. A collection with a network shows a small tag on the
Collections screen.

To open a valve's record from a trace, the collection needs the valves layer on
its map.

## Run a trace

1. Open the collection's map.
2. Tap **More**, then **Trace a network**. A panel opens across the bottom.
3. Choose what to find:
   - **Shut off** (the starting choice for a water network) lists the valves to
     close and the pipe that goes out of service.
   - **Everything connected** highlights every pipe joined to the one you tap.
   - **Upstream** and **Downstream** appear for sewer and storm networks, which
     have a flow direction.
4. Tap a pipe on the map. If you tap too far from a pipe the app says "No pipe
   near that spot. Tap closer to a pipe."

The panel shows the number of pipes and their length. For a shut-off it lists
the **Valves to close**, each with a number that matches the number on the map.
Tap a valve in the list to show it on the map. Tap **Open record** to open
that valve's record, for example to add an inspection or exercising note.

While the panel is open, a tap on the map picks the spot to trace instead of
selecting a feature. Close the panel with the **X** to go back to normal.

## When a valve will not turn

Tap **Will not turn** next to a valve. The trace runs again and goes past it, so
you get the next valves out. The stuck one is listed under **Stuck valves the
shut-off had to go past**, so it is not forgotten. Tap **Turns after all** to put
it back.

## What else the list can show

- **Already closed**: valves the data marks as shut. They are not asked to be
  closed.
- **Valves at the end of a line, nothing beyond them**: listed so you know,
  but not asked to be closed.
- A warning when a valve sits at a junction (check which pipe it closes) or sits
  at the end of a line with another pipe just beyond it (the line may continue).

Customers and sources are not part of a trace in the app yet. The panel says so.
The portal can count customers for a shut-off; see [Network](/help/items/network).

## Offline

The first time you trace on a collection, the app gets a copy of the network
and keeps it on the phone. After that the panel opens straight from the copy,
checks for a newer one when it can, and says "Saved on this phone, so it works
with no connection." With no connection and no saved copy, it says it could not
get the network and offers **Try again**.

Saved networks are listed on the **Account** screen under **Saved utility
networks**, each with its size and a **Remove** button. Removing one frees
its space, and it downloads again the next time you open it while you are
online. Removing a collection from the phone also offers to remove its saved
network, and says when the network stays because another downloaded collection
uses it.

## Limits

- A network bigger than the phone can trace is not loaded. The panel says so, and
  you use the portal for it.
- If you lose access to the network, the saved copy is removed from the phone.
- If your sign-in expired, sign in again to get the network.
- The answer is only as good as the data. Valves and pipes that do not join in
  the data are shown on the portal's checker, not here.
