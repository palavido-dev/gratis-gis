---
id: items-pick-list
title: Pick list
seoTitle: "Pick lists: coded value domains shared by layers and forms"
summary: A reusable list of coded values with labels, referenced by fields on data layers and forms.
category: items/data
order: 90
complexity: intermediate
tags:
  - pick-list
  - item-type
  - schema
related:
  - items-data-layer
  - items-form
---

A **pick list** is an item whose body is a list of values, each
with a code and a label, optionally grouped, optionally with a
description and an icon. Fields on a data layer or form can
reference a pick list instead of carrying their own enum.

## Why pick lists are their own item

Reusable domain vocabularies (priority levels, status codes,
material types, asset categories) often appear in many layers and
many forms. If each carries its own copy of the list, renaming a
value or adding a new one means editing every layer. A pick list
item centralizes the vocabulary so the rename happens once.

## What's in a pick list

- **Entries**, each with:
  - **Code** (the value stored in the database; usually short).
  - **Label** (what users see; can change without rewriting data).
  - **Description** (optional, surfaced in tooltips).
  - **Color and icon** (optional, used by symbology and form
    rendering).
  - **Sort order**.
- **Groups** (optional). A two-level hierarchy for long lists.

## Referencing a pick list from a field

In the data layer schema editor (or form question editor), pick
**Pick list** as the field's type and select the item. The field
stores the **code**; UIs that render the value (attribute table,
popups, form rendering) substitute the **label** automatically.

You can override the displayed labels per-binding without forking
the pick list (useful when a field on one layer wants "Critical"
where the canonical label is "Severity 1").

## Editing entries

Adding new entries is always safe. Renaming a label is always
safe. **Changing a code** is constrained: if there's data already
written with the old code, the portal warns you and offers to
remap existing rows during the save.

**Deleting an entry** is similarly constrained: if any row
references the entry's code, deletion is blocked until those rows
are remapped or cleared.

## Make a pick list from the values a field already has

If a text field was filled in freely and you now want it to be a list,
you do not have to type the entries. Open the layer in a map, open the
attribute table, **right-click the column header** and choose
**Convert to pick list**.

You first see a preview and nothing changes yet:

- Every different value in the field, with how many records have it.
- Values that differ only in capital letters or spaces (for example
  "Oak", "oak" and " Oak "). Tick **Merge** to give each one a single
  spelling. This rewrites those records, and the preview says how many.
  Each change is saved as a normal edit, so the history, sync to
  phones and **restore to a time** all keep working. If you do not
  tick it, every spelling stays in the list, so no record becomes
  invalid.
- How many records are blank. Blanks stay blank and are never an entry.

A list of more than 50 entries gets a warning, because a long list is
slow to pick from on a phone. A list of more than 200 entries, or
values that are sentences, cannot be converted: that field is really
free text.

Only the layer's owner, an admin, or someone with the **Manage** share
can do this, and only on a text field that has no list or range yet.

Just before it changes the field, the portal counts the values again. If
something new was saved while you were looking (a phone syncing, someone
typing), nothing is converted and you see the updated list to check first.

After the conversion forms and the field apps show the field as a choice,
and the portal accepts only values from the list. A phone that still has
an older form copy may send another value. The record is accepted, never
refused, and marked for review. If the value matches an entry apart from
capital letters or extra spaces, the entry's spelling is stored and
nothing is marked. To fix the marked ones, right-click the column header
and choose **Review values outside the list**. For each value you pick the
entry it should become, or add it to the list.

## Sharing

Pick lists are usually broadly shared (Organization or Public) so
many items can reference them. The standard three-tier sharing
applies; if a user can read a layer but not its referenced pick
list, they see the raw code, not the label.

## See also

- **Geo boundary**. The same item-pattern for reusable polygons.
