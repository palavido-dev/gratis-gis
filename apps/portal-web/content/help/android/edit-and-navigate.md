---
id: android-edit-and-navigate
title: Edit, move, delete and navigate
seoTitle: "Edit, move, delete and navigate to features in the GratisGIS Field app"
summary: Change a feature's attributes or position, add and open its related records, delete it, see the own-edit time limit, and walk to a feature with a live distance and arrow.
category: android
order: 8
complexity: basic
tags:
  - field
  - android
  - edit
  - navigate
  - beta
related:
  - android-map
  - android-outbox
---

Tap a feature on the map to open its details, then pick an action.

![Feature details with Edit, Move, Navigate and Delete](/help/android/feature-details.png)

## Edit

**Edit** opens the form with the current answers. Change what you need and
choose **Save changes**. If you changed nothing it says "Nothing was
changed." The edit goes to the [Outbox](/help/android/outbox) and a
**Queued** mark shows on the feature until it is sent.

You can clear an answer: emptying a box and saving blanks it on the
server too. If you leave with Back after changing something, the app asks
before it throws your changes away. If the app is closed while you are
editing, your changes and photos are still there when you open it again.

## Move

**Move** changes where a feature is.

- **A point:** pan the map to put the crosshair where the point should
  be, then tap **Move here**.
- **A line or polygon:** pan to a vertex and tap **Pick vertex**. It is
  ringed. Pan to where it should go and tap **Move here**. Repeat for other
  vertices, then **Done**. **Undo** reverses the last move and
  **Start over** discards the lot.

The length or area updates as you move.

## Related records

When the feature has related tables (sampling visits under a site, for
example), its details show one card per table with the count and the
newest three records. **See all** lists the rest. A record you added on
this phone and has not been sent yet comes first, marked **Not sent**.
The chips above the details (**Sampling visits 11**) jump to each card.

The button under each card is named for what you add, such as **Add
sampling visit**. The form that opens says which feature the record is
for (**For SW-03 Outfall**), and the link to the feature is filled in
for you, offline too. When you submit you are back on the feature and
the new record is in its card.

A related layer that has points (photo points around a site, for
example) opens its form on the map instead. The point starts at your GPS
fix, or on the feature when there is no fix yet, and you can move it
before you submit. A related layer of lines or polygons is listed but
cannot be added from the details yet: use the browser for those.

Tap a related record to open its details; **Back** returns to the
feature. Related tables are only added from their feature, so they are
not offered as forms of their own.

## Delete

**Delete** asks first. The feature leaves the map at once and is deleted
on the portal when the edit uploads.

When the feature has related records, the question says which go with
it (**Sampling visits (3)**) and the button reads **Delete all**. If the
phone is offline and the collection is not downloaded, it says that
related records you cannot see now are deleted too. Related records you
added on the phone and have not sent are dropped with it. A related
table can be set to refuse the delete while it still has records: the
question then says so, and you delete those records first.

## The edit window

If a layer limits you to your own records, the collection's owner can
also limit how long you may change them (30 days from when you made
them, by default). The details then show how many days are left to edit.
After that they say "This record can no longer be changed. The time for
editing it has passed." and the actions are unavailable. Other people's
records cannot be changed by someone limited to their own.
The portal enforces this; the app only stops you from starting an edit
that would be refused.

## Navigate

**Navigate** points you to a feature.

![The Navigate overlay with an arrow and distance](/help/android/navigate.png)

The screen shows **Heading to** the feature's name, a large arrow, and
the distance, which updates as you walk. When you are close it says
**You're here**. **Stop** closes it.

- **If the GPS signal is lost** (no new fix for about ten seconds), the
  screen says so and shows no arrow, rather than steering you by an old
  position. It comes back with the next fix.
- **The arrow** follows the phone's compass when you stand still, and your
  walking direction when you move. A line underneath says which it is
  using. If the compass looks unsteady, move away from vehicles and
  metal, or wave the phone in a figure eight.
- A phone with no compass uses your walking direction, so take a few
  steps and the arrow follows.
- **GPS accuracy** is shown. When it is rough, the distance may be off by
  about that much.

It is a straight line to the feature, not a route along roads or paths,
and it works offline.
