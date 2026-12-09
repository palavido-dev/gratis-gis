---
id: android-adding-features
title: Adding features
seoTitle: "Add points, lines and polygons in the GratisGIS Field app"
summary: Place a point, line or polygon at your GPS position or a crosshair, average the position, snap to nearby features, and read the GPS pill.
category: android
order: 6
complexity: basic
tags:
  - field
  - android
  - capture
  - gps
  - beta
related:
  - android-forms
  - android-gps-and-receivers
---

Tap **Add feature** in the thumb stack. If the collection has more than
one editable layer, **What are you adding?** lists them with their
shape: **Point**, **Line** or **Polygon**. Pick one and the placement
panel opens at the bottom of the map.

![The map before placing, with the Add feature button](/help/android/1d-idle.png)

The panel that opens after you pick a layer looks like this for a line:

![The placement panel for a line](/help/android/1e-mid-line.png)

You need a downloaded collection to add features. Nothing asks for
location until you use it. The first time, the app explains why it
wants your location, then asks Android for permission. It reads the
position only while the app is open, and saves it only with the
features you submit. If you choose **Not now**, the crosshair still
works.

## The GPS pill

![The GPS pill with its colour band](/help/android/map-gps-pill-band.png)

The pill at the top of the map shows the current accuracy in metres and
a word for it:

| Word | Accuracy |
|---|---|
| Excellent | 5 m or better |
| Good | up to 15 m |
| Fair | up to 50 m |
| Poor | worse than 50 m |

It also reads **Waiting for GPS fix**, **GPS is off**, or **Location
is off. Tap to allow.** Tap it when it asks for something. If Android
gave the app only approximate location, the pill says so and opens
settings so you can turn on precise location.

## A point

1. Choose **My location** to put the point where you stand, or put the
   crosshair over the spot and choose **Crosshair**. To move the
   crosshair, drag the map, or tap the map: the tapped spot slides under
   the crosshair. The panel says "Tap the map or drag it to place".
   While placing, a tap on an existing feature moves the crosshair
   there, rather than opening it.
2. The form opens. Fill it in and **Submit**.

![A point placed, with the form over the map](/help/android/1f-form-over-map.png)

**Average 10 fixes** is a switch above the buttons. When it is on,
**My location** collects ten GPS fixes and uses their average, which
smooths out jitter. Hold still while it counts. It shows how many it has
and the current accuracy. **Accept now** uses what it has so far.
Fixes whose accuracy is worse than a limit are skipped, and the panel
tells you how many. The limit is the collection's GPS accuracy
requirement, or 10 m when it has none. If every fix is worse than the
limit, the panel says nothing has counted yet. Move to open sky, or tap
**Accept now** to use the current fix: it asks before keeping one that
is looser than the requirement.

![Averaging, with skipped fixes counted](/help/android/1e-averaging-skipped.png)

### When the GPS is not accurate enough

![The GPS accuracy warning](/help/android/gps-warning.png)

A collection's owner can set the accuracy they need, for example 5 m. If
you place a point at your GPS position (or an averaged one) and the fix
is looser than that, the app asks: **The GPS fix is not accurate enough.**
It tells you your accuracy and the requirement, and offers **Wait for a
better fix** (the default, which clears the point) or **Capture anyway**.
It never blocks you. A point captured anyway is flagged so someone can
review it: the layer's `gps_accuracy_m` and `gps_below_requirement`
columns are filled where the layer has them. The same warning appears when you tap **Use my location** in the form.
A point you place by hand with the crosshair, and **Update Point**, are
not warned, since they are not GPS readings. Only points are checked:
**Vertex at my location** on a line or polygon is not.

You can ask for more than the collection does with **Stricter GPS
accuracy on this device** in Account. It can never be looser than the
collection's requirement. Streaming uses the same limit.

## A line or a polygon

![A line being drawn](/help/android/1e-mid-line.png)

1. Choose **Add vertex** to drop a vertex at the crosshair, or
   **Vertex at my location** to drop one at your GPS position. Walk and
   repeat.
2. The panel shows the **Vertices** count, and the length of a line or
   the area of a polygon, updating as you go.
3. **Undo** removes the last vertex. **Cancel** throws the shape away.
4. **Finish** closes the shape and opens the form.

![A polygon being drawn](/help/android/1e-mid-polygon.png)

A line needs at least two different vertices and a polygon at least
three. A polygon that crosses itself, or encloses no area, cannot be
finished; the panel says what is wrong, and **Undo** or moving a vertex
fixes it. Length and area use your phone's regional units.

![A polygon that crosses itself](/help/android/1e-polygon-crosses-itself.png)

## Streaming capture

![Streaming a line while walking](/help/android/stream-panel.png)

For a long line or a boundary, tap **Stream** instead of tapping a vertex
at every bend. The app then drops a vertex by itself every few metres you
walk (3 m by default, shown as 10 ft in US units). The panel reads **Streaming: a vertex every 3 m of
walking. You can still add vertices by hand.** (The screen shows one
unit, chosen by your phone's region.)

- **Pause** and **Resume** stop and restart it without losing the line.
  Hand-placed vertices still work while it runs or is paused.
- **Undo last 10 s** removes what was streamed in the last ten seconds
  (for example when you strayed), but never a vertex you placed by hand.
- A fix whose accuracy is looser than the limit is not used. The limit is
  25 m unless the collection's owner set a GPS accuracy requirement (or
  you set a stricter one on this device), which then replaces it. The panel counts the skipped fixes ("3 fixes skipped,
  looser than 25 m").
- When you tap **Finish**, runs of streamed vertices are thinned to
  about 0.5 m, so a straight stretch is not hundreds of points. Both ends
  and every vertex you placed by hand are kept.
- Streaming keeps going with the screen off or another app in front, but
  only with **precise location** allowed for the app (an external receiver
  alone is not enough, and neither is "Approximate"). If it cannot, the panel
  says streaming will stop when the screen locks. Android 13 and later also
  asks to allow notifications as streaming starts; while it runs, a
  **Streaming a line** notification says so. Open the app from it to pause or
  finish. It stops when you pause, finish or cancel.

Length or area and the vertex count update as vertices arrive.

If the app is closed or killed while you are drawing a line or polygon,
the next time you open the map it asks whether to **Resume** the unfinished
shape (every vertex so far is kept; streaming comes back paused) or
**Discard** it. This works whichever collection the map opens on: if the
shape belongs to another one, the question names it, and **Resume** opens
that collection and carries on. Hand placed vertices are saved at once, streamed ones every
few vertices. Once the form opens, the feature is kept as a draft from that
moment, before you answer anything.

## Snapping

While you place with the crosshair, the pin jumps onto a nearby vertex
or edge of another feature, and its ring turns magenta when it will.
Your GPS position is never snapped. Turn snapping off with **Snap to
features** in Account. The choice is kept on the phone.

## Placing with the form open

The form opens over half of the map. Drag the handle to make it taller
or shorter. For a point you can change your mind: **Update Point** moves it to
the crosshair, **Use my location** moves it to your GPS position, and
**Undo** puts it back. The panel shows
**Not set** until a point has been placed.

## Moving a feature later

Open a feature and choose **Move**. See
[Edit, move, delete and navigate](/help/android/edit-and-navigate).
