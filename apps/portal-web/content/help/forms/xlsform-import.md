---
id: form-xlsform-import
title: Importing an XLSForm
seoTitle: "Import an XLSForm from Survey123, ODK or KoboToolbox"
summary: Bring a Survey123, ODK, or KoboToolbox XLSForm into a GratisGIS form item.  The form designer's Import button accepts .xlsx alongside .json.
category: forms
order: 30
complexity: basic
controls:
  - id: form-import-button
    label: "Import button on the form designer toolbar"
tags:
  - forms
  - xlsform
  - survey123
  - import
  - migration
related:
  - items-form
---

The form designer's **Import** button accepts XLSForm `.xlsx`
files in addition to native `.gratisgis-form.json` exports. Drop
a Survey123 template, an ODK form, or a KoboToolbox export onto
the picker and the translator produces a GratisGIS form you can
immediately edit + publish.

This is the standard migration path off Survey123.

<!-- screenshot: form designer Import button highlighted, file picker open showing an .xlsx file selected -->
## How to import

1. Open the form designer.
2. Click **Import**.
3. Pick an `.xlsx` (the file picker accepts `.xlsx`, `.xls`, and
 `.xlsm`).
4. Confirm the replacement. Existing questions on the form are
 replaced wholesale.

The result drops you into the designer with the imported questions
ready to edit.

## What translates cleanly

- **Question types**: text, integer, decimal, date, time,
 datetime, geopoint, geotrace, geoshape, image, audio, video,
 file, barcode, note, acknowledge, calculate, hidden, range, rank,
 select_one, select_multiple.
- **begin_group / end_group** become group containers.
- **begin_repeat / end_repeat** become groups with `repeat: true`.
- **Appearance refinement**: text+multiline → multiline question;
 text+url → URL question; integer+rating → rating.
- **Choice lists**. Looked up by `list_name`.
- **Labels, hints, defaults**, `required`, `read_only`.
- **Multi-language labels**. The bare `label` column wins; first
 `label::*` variant is the fallback.
- **Settings sheet**. `form_title` becomes the form title.

## Survey logic that carries over

The importer turns these into working form logic:

- **`relevant`** becomes the question's (or section's) visibility rule.
- **`constraint`** and **`constraint_message`** become the question's
 check and its message.
- **`calculation`** becomes the question's calculated value.
- **`required`** and **`read_only`** written as expressions (not just
 yes or no).
- **`select_one_external`** with an `external_choices` sheet becomes an
 ordinary choice list.

Only shapes that behave the same as in Survey123 are carried: tests
on an answer (equal, not equal, a number above or below a limit,
blank or not blank), `and`, `or`, `not()`, `selected()`,
`count-selected()`, `string-length()`, `contains()`, `starts-with()`,
`ends-with()`, simple arithmetic, `concat()`, `if()`, `abs()`,
`floor()`, `ceiling()` and comparing a date with `today()`.

## What is listed instead

Anything else is kept as text on the question (`meta.xlsform`) and
listed in the import warnings with the reason and what the form does
instead: a `relevant` that is not carried leaves the question
visible, a `constraint` that is not carried applies no check, a
`calculation` that is not carried leaves the value empty. If a
required question would become impossible to answer because of that,
**Required** is turned off and the warning says so.

In the designer, a banner above the questions says how many pieces
did not carry over. Open it to see each one: the text from the
spreadsheet, why it was not carried, and what the form does instead.
**Go to question** jumps to it. Write the rule yourself on the question
and the piece drops off the list, or choose **Mark as handled** to keep
the text on the question and stop counting it. Sharing the form, or a
data collection that uses it, asks you to confirm while pieces are
still unresolved.

Not carried today:

- **`round()`** (it rounds negative halves differently from our forms: -2.5
 gives -3 there and -2 here), **`regex()`** unless the pattern pins both ends
 itself (starts with `^`, ends with `$`, no top-level `|`) and uses only plain
 classes, groups and counts; **`pulldata()`** (it reads a CSV file the import does
 not bring; add the data as a layer or pick list and look it up),
 `indexed-repeat()`, `once()`, `mod`, date arithmetic.
- Arithmetic inside another expression, such as `(${a} + ${b}) * 2`.
- References to a question inside a repeat from outside it.
- **`choice_filter`** (choices that narrow from an earlier answer).
  The list shows every choice for now.
- **`repeat_count`**: people add as many entries as they need.

Pattern checks (`regex()`) that carry over count an emoji as one
character, so a limit such as `^.{1,50}$` lets a person type 50 emoji.
Apps built on Java, such as ODK Collect, also accept a trailing line break
after a pattern that ends in `$` and treat non-ASCII spaces differently from
the web, so a pattern that leans on either can behave slightly differently
here.

## What gets dropped

- **Meta question types** (`start`, `end`, `today`, `deviceid`,
 etc.). GratisGIS records submission timestamps + the
 submitter's identity automatically, so these don't need to be
 declared.
- **Audit metadata.**
- **`bind::*` / `body::*` extension columns.**
- **Image-map appearance.**

Unrecognized rows produce a warning and are skipped, so a
95%-supported survey still imports cleanly.

## After import

- **Field bindings**: if the imported form should write into an
 existing data layer, link the data layer at the top of the
 form designer and the importer's question ids will auto-bind
 to matching field names.
- **Validation**: walk the warnings panel; each warning links to
 the question that needs attention.
- **Test it**: switch to the **Preview** tab and submit a test
 response.
