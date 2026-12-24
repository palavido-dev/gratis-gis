---
id: items-restore-to-a-time
title: Restore to a time
seoTitle: "Restore a data layer to an earlier time after a mistake"
summary: How the owner of a layer or an admin puts records back after a mistaken edit or delete, picks just the records that were hurt, and undoes the restore if needed.
category: items/data
order: 25
complexity: basic
tags:
  - data-layer
  - restore
  - history
  - undo
related:
  - items-data-layer
  - items-data-collection
---

Someone deletes the wrong records, or a bulk edit overwrites a column
for a whole crew. **Restore to a time** puts those records back the way
they were, without going to a backup and without losing the good work
other people did since.

It works from the layer's edit history, so it needs no setup. You pick
the period of the mistake, look at what changed in it, choose the records
to put back, and press **Restore**. Afterwards you can undo the restore.

## Who can use it

Only the layer's **owner** and an **admin** of the organization. Nobody
else sees the page, even for records they added themselves.

## Turning it on

It is **off by default**. An administrator of the install (the person
who runs the server, not only an admin in the portal) turns it on:

1. Add the line `PORTAL_RESTORE_TO_A_TIME=1` to the portal's `.env`
   file (the `.env.example` file has the line, commented out).
2. Restart the portal (`docker compose up -d`, or `./infra/deploy.sh`
   on the next upgrade).

Until then, the **Restore to a time** bar does not appear on a layer's
page, and the address answers "not found". If you own a layer and the
bar is missing, ask whoever runs your portal.

## Open it

Open the data layer, choose the **Source** tab, and use the **Restore to
a time** bar under the version history.

![The Restore to a time bar on a data layer's Source tab](/help/items/restore-to-a-time-bar.png)

If the item has more than one layer, the page first asks which layer to
restore. Restoring one layer never touches another.

## The four steps

The top of the page shows where you are: **When**, **Find**, **Decide** and
**Review**.

### 1. When

Say when the mistake happened.

- **Quick choices** fill in the period for you: **Last hour**, **Today**,
  **Yesterday** and **Last 7 days**.
- Or set **From** and **To** yourself, in your own time zone.
- **Show busy times** lists the stretches when people were editing the
  layer, with who and how many records. One person's edits close together
  count as one stretch. Click one to use it as the period. This is the
  quickest way when you know who made the mistake, or roughly when.

![Step 1, picking the period, with the busy times listed](/help/items/restore-to-a-time-when.png)

Then choose **Find the changed records**.

### 2. Find

The page tells you how many records changed in that period. **None are
chosen yet.** That is on purpose: on a layer many people edit, you want to
narrow down to the records that were hurt before you choose anything.

Narrow it down with:

- **Kind of change**. Each count is a button you can switch on:
  **Deleted**, **Changed**, **Moved**, **Added**, and **History not kept**
  (the layer no longer remembers how those records looked before, so they
  cannot be put back).
- **Person**. Only edits by one person.
- **Field**. Only records where a certain field changed.
- **Area**. Draw an area on the map, or use what the map is showing.
  Click a row to find its record on the map. Zoomed out, the dots turn
  into counted groups. Each kind of change has its own colour and its own
  shape, so you can read the map without telling colours apart.
- **Include records with no location**, when some changed records have
  none.

Records show by name when the layer has a name-like field, and by the
start of their id when it does not. **Compare** on a record shows what it
looked like **Before the period**, **Where the period left it**, and
**Now**, side by side.

![Step 2, the changed records in a list and on a map](/help/items/restore-to-a-time-find.png)

When the list is the one you want, choose all of it (**Choose the 8
shown**, with your own count), or tick records one by one, then
**Continue**.

### 3. Decide

Choose what to put back:

- **Only what the mistaken edits changed** (recommended). Other people's
  good edits to the same records stay. A field that was changed again
  afterwards is left alone and listed.
- **The whole record, as it was.** Any record somebody else edited as well
  is left alone.

Two more boxes appear when they apply:

- **Also remove the records that were added in this period.** A record
  that has related records, or was edited since, is kept.
- **Also act on records edited again after the period.** Only fields that
  still hold the mistaken value are put back. Left unticked, those records
  are left alone.

![Step 3, choosing what to put back](/help/items/restore-to-a-time-decide.png)

Under the choice, the page says in words what will happen, for example
"Bring back 2 deleted records" and "Put the old values back on 6 changed
records". Choose **Review**.

### 4. Review

The last step shows what the restore would do, in plain counts: how many
records come back, how many are put right, how many are left alone and
why, and who made the edits.

Read the notes under **Check this selection**. The page warns you when:

- the records include work by more than one person, because a single
  mistake usually has one author;
- the records are spread far apart (more than about 25 km, or 15
  miles, shown in your own units), because a mistake is usually in one
  place;
- some records were edited again after the period.

If the selection is one person in one area, it says so.

On a bigger selection from more than one person (over 100 records) you
must **type the number of records** before you can go on. It is a speed
bump on purpose.

![Step 4, reviewing the selection before restoring](/help/items/restore-to-a-time-review.png)

**Restore up to** and your count puts the records back. Each record is checked again at
that moment, so the final number can be a little lower than the review
showed, and **nothing is overwritten that someone changed since**.

## What comes back

- A deleted record comes back **with the same id**, so nothing is ever
  duplicated. Its attachments come back with it. If related records in
  another layer were deleted along with it, restore that layer too, for
  the same period. They come back linked to it.
- A changed record gets the old values back, field by field.
- A moved record goes back to where it was.
- Restoring writes new edits to the layer's history. It does not rewrite
  history, which is why it can be undone.

## Big restores run in the background

Up to 500 records are restored while you wait. A bigger restore runs in
the background, a few hundred records at a time, up to 20,000 records
in one restore (the page says if you choose more). You can leave the page
and come back to it from **Earlier restores**. If it stops part of the
way, the page says so, and tells you what was done and what was left
alone.

## Undo a restore

**Earlier restores** on the first screen lists every restore run on the
layer, with when, who, and how it ended. **Open** one to see exactly what
it did, record by record. **Undo** it from there: choose **Undo this
restore**, then **Yes, undo it**.

![Undoing a restore](/help/items/restore-to-a-time-undo.png)

Undo puts back what the restore changed, and records someone has edited
since keep their edit. You can undo a restore that finished or one that
stopped part of the way.

## What this is not

- **Not a backup.** It uses the edit history the layer keeps. Records
  marked **History not kept** cannot be restored, and an edit older than
  the history the portal keeps cannot be found. For a whole install, see
  [Backups](/help/admin/backups).
- **Not for several layers at once.** It restores one layer at a time.
- **Not for everyone.** Collectors and editors who do not own the layer
  cannot use it, even for their own records.
