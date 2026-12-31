---
id: android-forms
title: Forms and photos
seoTitle: "Fill in forms, take photos and save drafts in the GratisGIS Field app"
summary: How the form opens, the question types it supports, photos from the camera or gallery, audio, barcodes, signatures, repeating groups and drafts.
category: android
order: 7
complexity: basic
tags:
  - field
  - android
  - forms
  - photos
  - beta
related:
  - items-form
  - forms-question-types
  - android-outbox
  - android-voice-capture
---

The form is the one designed in the portal. The app runs the same form
logic as the portal, so required questions, conditional questions and
calculated values behave the same way. A layer without a custom form
gets a form drawn from its fields.

![A form open over the map](/help/android/form-light.png)

## Filling it in

The form opens in a sheet over the map. Drag the handle to switch
between **Half height** and **Full height**. A form with pages shows
**Page 1 of 3** with **Next** and **Back**.

![A form with pages](/help/android/form-mode-page-1.png)

The form's header has **Close** (leave the form; it is kept as a draft and
the phone says "Draft saved") and **Discard** (delete it, photos included,
after asking). On a form with pages, **Back** along the bottom goes to the
previous page.

The buttons along the bottom are **Submit** and **Save draft**.
**Submit** puts the feature in the Outbox. **Save draft** keeps it
on the phone, unsent, closes the form and says "Draft saved". A required question left empty is marked
**Required**, and **Submit** will not go until it is answered.

## Question types

![A form with a text question and a repeating group](/help/android/form-types-light.png)

Text, numbers (small whole-number ranges get minus and plus buttons),
yes and no, choices, dropdowns that open as a searchable list, and
dates and times all work. Choices come from
the pick lists downloaded with the collection, so they work offline.
Also supported:

- **Sliders, ratings and scales.** A slider shows **Slide to answer** until you
  touch it, then the number it is on. A rating is a row of stars, hearts or
  thumbs. A likert question is a row of numbered points with a word at
  each end, and a Net Promoter Score question is a 0 to 10 scale. **Clear**
  takes the answer back.
- **Photos.** See below.
- **Audio.** **Record audio** records a clip on the phone. The count shows
  under it. Allow the microphone when asked.
- **Files.** **Add file** attaches a file, up to the limit set for that
  question.
- **Consent.** The text is shown in full, with a box under it. Ticking
  the box saves that you agreed, when, and the words you saw. The date
  and time appear beside the box in your phone's own time and language.
- **Names and addresses.** One box for each part the form asks for, such
  as **First name** and **Last name**, or **Street address**, **City**,
  **State / region**, **Postal code** and **Country**. Parts you leave
  empty are not saved, and a question with every part empty counts as
  unanswered.
- **Barcodes and QR codes.** **Scan** opens the camera, which reads the
  code by itself.
- **Signatures.** Draw, then **Save signature**. Clearing one asks first.
- **Repeating groups.** **Add an entry** adds a block of questions, and
  **Remove entry** deletes one (it asks first, since it deletes the
  photos inside).
- **Image hotspots.** Tap the picture to place a point. A single-point question moves the point with each tap; one that allows more adds points in order and drops the oldest past the limit. Drag a point to fine-tune it, **Undo last point** takes the last one off, and **Clear** removes them all. With TalkBack, each point has actions to move or remove it, and the picture has **Add a point at the centre**.
- **Sketches.** **Draw** opens a screen of its own: draw with a finger or a stylus, **Undo last stroke** takes off the last stroke, **Clear** wipes the strokes, and **Done** saves the picture. Back asks before dropping strokes you have not saved. **Edit drawing** goes back to a saved drawing and adds to it. Opening it and tapping **Done** without drawing leaves the saved picture exactly as it was. A drawing that came from the web is saved again at up to 1024 pixels wide once you edit it. If the author set a size limit for the drawing, the phone keeps to it while the drawing is still open. A drawing from the web that is too large for the phone is shown as "Sketch too large to show here": it stays on the portal as it is, you can clear it but not draw over it, and editing other answers never sends it. A repeating section holding one cannot be edited on the phone, so change that section on the web.
- **Videos.** **Record** opens the camera on a screen of its own: **Record** starts a clip, **Stop** ends it, and **Play** shows a clip you took. The phone records only; it does not pick a video from the gallery. A clip is saved as soon as it stops, up to the length the form allows (60 seconds when the form sets none) and never over 25 MB, and it is sent with the record. If the microphone is not allowed the clip has no sound, and the screen says so. A phone call, locking the screen, switching to another app, turning the phone or pressing Back stops the recording and keeps what was recorded. A phone without room for a whole clip says so instead of starting. If the question holds one video, **Record video again** replaces it once the new clip is saved.
- **Grids (all four kinds).** Each row is a card with its name and its choices: one choice per row, several choices per row (boxes, in the order you tick them, stopping at the form's maximum), a dropdown for each column, or stars, hearts or thumbs. **Clear** takes a row's answer out again (it is not offered where every row must be answered). Once the form complains, rows still to answer say **Required**. A row the form no longer has keeps its answer untouched, and a saved answer the form no longer offers is named.
- **Location questions.** **Use my location** fills the latitude and
  longitude from your GPS position, or type them.

![A repeating group with two entries](/help/android/form-repeat-two-entries.png)

A few question types cannot be answered on the phone yet: the path, area, area (buffer), route and feature-pick
questions (the web cannot answer them yet either). They say **Fill this
question on the web**. If one of them is required, the form cannot be
sent from the phone yet, and a note at the top of the form names the
question as soon as you open it. If an optional one is skipped, the
confirmation after **Submit** names it as left blank.

## Photos

![The camera](/help/android/camera-preview.png)

On a photo question tap **Add photo**, allow the camera when asked, and
take as many pictures as you like. The shutter is the round button. The
screen shows how many you have taken and has a flash control.
**Retake** and **Delete** are on each picture, and **Done** returns to
the form. Your position is shown on the camera screen
(it says "No location yet" without a fix) and saved in the picture's
EXIF data. Nothing is drawn on the picture itself.

**From gallery** adds a picture already on the phone instead. Removing
a photo asks first.

![A draft with a photo](/help/android/draft-resumed-with-photo.png)

Photos stay on the phone and upload after the record is sent. They
count in the Outbox and show **Uploading photos** in Saved today.

## Photos on an existing record

When you edit a feature, a **Photos** section shows how many are
already on it. New photos are added to them.

## Drafts

Leave a form with **Close**, **Save draft** or the phone's Back button and
nothing is lost: it is kept as a draft, and the phone says "Draft saved". It shows under **Drafts** on the collection's page, and
a drafts chip appears on the collection's card. Tap it to carry on, or
**Discard** it.

![Drafts on a collection's page](/help/android/collection-page-with-draft.png)

## When the form changes under you

If the layer's form is changed in the portal while your record waits,
the app says **This form changed after you started this record**. Use
**Review answers** before you send it.

![The form changed warning](/help/android/form-drift-warning.png)

## Newer form engine needed

If the portal has a form that needs a newer app, the form says so and
asks you to update the app.
