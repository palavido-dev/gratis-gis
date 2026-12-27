---
id: forms-question-types
title: Question types
seoTitle: "Form question types and matching field types"
summary: The catalog of form question types and which backing field types they're compatible with.
category: forms
order: 20
complexity: basic
tags:
  - forms
  - question-types
related:
  - forms-form-designer
  - items-pick-list
---

A **question type** is the runtime widget a respondent
interacts with. Each type binds to a specific backing-field type;
the designer enforces compatibility.

## Text input

- **Short text**. One-line input. Compatible with `text`
 (varchar) fields. Settings: max length, placeholder, regex
 validation.
- **Long text**. Multi-line text area. Compatible with `text`
 fields without a length cap.
- **Email**. Short text with email validation. Compatible with
 `text` fields.
- **URL**. Short text with URL validation. Compatible with
 `text` fields.

## Numeric

- **Integer**. Whole number input with up/down spinner.
 Compatible with `integer` and `bigint`.
- **Decimal**. Floating-point input with configurable
 precision. Compatible with `decimal`, `float`, `double`.
- **Percent**. Decimal with `%` suffix and 0-100 default
 constraint. Stored as 0-100 (not 0-1.0).
- **Currency**. Decimal with a currency symbol prefix.

## Date and time

- **Date**. Calendar picker. Compatible with `date`.
- **Time**. Clock picker. Compatible with `time`.
- **Datetime**. Combined. Compatible with `timestamp` or
 `timestamp with timezone`.

## Choice

- **Single select (dropdown)**. One option from a list.
 Compatible with text or pick-list-typed fields.
- **Single select (radio buttons)**. Same data shape; different
 widget. Use for short lists where one-click is faster than a
 dropdown.
- **Multi-select (checkboxes)**. Multiple values. Compatible
 with text-array fields or with a delimited-list convention.
- **Single select (autocomplete)**. For long lists (50+).
 Searchable; the data shape is the same as the dropdown.

Choice lists can be inline (defined per question) or reference
a **Pick list** item (preferred for reusable vocabularies; see
**Pick list**).

## Scales and ratings

- **Rating**. A row of stars, hearts or thumbs. You choose the
 shape and how many (**Max stars**). The answer is the number
 picked.
- **Likert**. A row of numbered points (5 by default, 7 is common)
 with a word at each end, and optionally one in the middle, such
 as "Strongly disagree" and "Strongly agree".
- **NPS (0-10)**. A 0 to 10 scale for "How likely are you to
 recommend us?" type questions, with a caption you write.
- **Slider**. Drag between a minimum and a maximum, in steps you
 choose. The designer can show the chosen number beside the
 slider. On a phone it reads **Slide to answer** until it is
 touched, so an untouched slider is not mistaken for an answer.

All four are stored as a number, and they work on the web and in
the Android and iPhone apps.

## Name and address

- **Full name**. One box for each part of a name: prefix, first
 name, middle name, last name and suffix. In the designer, under
 **Components**, choose which parts to show and which are required.
 Parts left empty are not stored.
- **Address**. One box for each part: street address, apartment or
 suite, city, state or region, postal code and country. The same
 **Components** choice applies.

These work on the web and in the Android and iPhone apps.

## Consent

- **Acknowledge**. Shows a block of text you write (the **Body**)
 and a box to tick, worded by the **Agree label** (the default is
 "I have read and agree."). When someone ticks it, the form
 stores that it was ticked, when, and the exact words that were on
 screen. Changing the text later does not change what an earlier
 person agreed to. Make the question required if the form cannot go
 on without it.

It works on the web and in the Android and iPhone apps. The phone
shows the whole text, never a cut-off version.

## Grids and ranking

- **Matrix (single)**, **Matrix (multi)**, **Matrix (dropdown)** and
 **Matrix (rating)**. A grid with a statement on each row. Single
 picks one column per row, multi picks several, dropdown gives
 each column its own list of choices, and rating gives each row a
 number.
- **Ranking**. The responder puts a list of choices in order. On the
 web they drag, or use the arrows. On the phones they use the arrows
 (up, down and remove), and tap a choice in the Available list to add
 it at the end. The answer is the ranked choices, best first.

Ranking works on the web and in both phone apps. Grids work on the
web only for now (see the table at the end of this page).

## Spatial

- **Location** (`geopoint`). Compatible with `point` geometry.
 The capture mode decides the control:
 - **Auto** (default): a "Capture location" GPS button plus a
   small map. Tap the map or drag the pin when you are reporting
   a spot you are not standing on, or have no GPS fix.
 - **Map**: the map only; tap or drag the pin. If the map cannot
   load (no WebGL, or the map library is blocked), the GPS button
   and latitude and longitude boxes appear instead.
 - **GPS**: the GPS button only, no map.
 - **Manual**: latitude and longitude boxes.
- **Path, Area, Area (buffer), Route and Pick a feature**. These
 appear in the designer's palette marked **soon**, because nothing
 can answer them yet, on the web or on a phone. To collect lines
 and polygons today, use the map's own drawing tools in the field
 app or the portal rather than a form question.

## File and media

- **Photo**. Camera capture or upload. Stored as a feature
 attachment.
- **Audio**. Microphone capture or upload.
- **Video**. Camera capture or upload. Often size-capped per
 org settings.
- **Signature**. Touch-pad signature capture. Stored as a PNG
 attachment: uploaded as soon as you stop signing when there is a
 connection, otherwise when the response syncs.
- **File**. Any document upload (PDF, DOCX, etc.).

## Special

- **Note**. A non-input that displays helper text. Doesn't
 produce a stored value.
- **Calculate**. A non-input that computes a value from other
 questions and stores it. Compatible with any field. Common
 use: a "completed_at" timestamp set to `now()` on submit.
- **Barcode**. Camera-based barcode/QR scanner. Compatible with
 text fields.

## Which question types work where

Every question type is meant to work on the web and in both phone
apps. Today a few do not, and a form that has one tells the person
instead of leaving a gap:

| Question type | Web | Android and iPhone |
|---|---|---|
| Everything on this page not listed below | yes | yes |
| Matrix (all four kinds) | yes | not yet |
| Sketch | yes | not yet |
| Video | yes | not yet |
| Path (line), area, area (buffer), route, pick a feature | not yet | not yet |

Image choice, image and image hotspot work on the web and in both phone apps. A phone
shows a picture it has fetched once with no connection, but only for a
picture the form gets at an `https` address (or one kept on the portal
or typed in as a `data:` picture). A picture at an `http` address shows
as **Picture not available** on a phone, and an image choice can still
be answered by its label. An image hotspot needs its picture to place a point, so on a phone with no connection and no copy of the picture it says so and cannot be answered until the picture is there (downloading the collection keeps it).

On a phone, a question it cannot answer says **Fill this question on
the web**. If that question is required, the form cannot be sent
from the phone and says which question is the problem as soon as it
opens. If it is optional, the confirmation after **Submit** names it
as left blank. When you design a form that people will fill in on
phones, keep required questions to the types that work there.

## Where the answers go when you export

A consent box, a name, an address and a grid are not single values,
so they do not have a column on the layer. They still come out when
you download the layer as CSV and in every format of the
organization export (GeoJSON, shapefile, geodatabase, GeoPackage and
CSV), as columns worked out from the form:

- **Consent**: one column that says whether it was ticked, one with
 when (UTC), and one with the exact words the person saw.
- **Name**: one column, last name first, like "Smith, Jane A.".
- **Address**: one column on one line.
- **Grid**: one column for each row, named "Question / Row".

Older records export the same way, with nothing to redo.

## See also

- **Conditional logic**. Showing or hiding questions based on
 answers.
- **Form designer**. The visual builder that orchestrates
 these.
