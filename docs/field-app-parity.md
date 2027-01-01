# Field app parity table

The Android and iOS field apps ship the same features. This table is the
record of that. Every user-facing field app feature has one row, with its
status on each app. `scripts/check-field-app-parity.mjs` reads it, and the
**Field app parity** CI check uses it to block a release that would put the
two apps out of step.

Last checked against the code at main 5351dc35 and android-v1.3.2
(Dec 21 2026). Rows come from `clients/android` and `clients/ios`, not
from plans.

## Status values

| Value | Meaning |
|---|---|
| `yes` | Built, and a user can reach it. |
| `no` | Not built on that app. If the other app has it, that is drift and it blocks a release. |
| `limit` | Cannot be built on that app because of the platform. The **Platform limit** column must say why. |

A row passes when both apps are `yes`, when both are `no` or `limit`, or
when one app is `yes` and the other is `limit` with a reason. A row with
`yes` on one app and `no` on the other fails the release check.

## Rules

- A PR that adds or finishes a feature on one app edits its row in the same
  PR. When the second app catches up, that PR flips its own cell to `yes`.
- Mark `yes` only when a user can do the thing: the row can be tapped, the
  action is reachable. A string, a model or a function that nothing calls is
  not `yes`.
- Do not use `limit` to get a release through. It is for things the
  platform does not allow. If the app could build it, the cell is `no`.
- Add a row when you add a user-facing feature. The check cannot find a
  feature nobody listed (see "What the check cannot catch" below).
- Keep each row on one line with four cells after the name. The checker
  reads it.

## Platform differences

External GNSS receivers connect differently. Android supports classic
Bluetooth serial and USB. iOS can do neither (classic Bluetooth needs MFi
hardware, and iOS has no USB serial), so iOS connects receivers over
Bluetooth LE and the classic link row is a platform limit on iOS. Android has
no Bluetooth LE link yet.

Background sending also differs. Android runs a job as soon as there is a
connection. iOS only offers background slots that the system schedules, so the
scheduled-send row is a platform limit on iOS.

## The release check

Android and iOS ship the same features. This table lists
each user-facing field app feature with its status on both apps, and the
**Field app parity** check (`.github/workflows/field-app-parity.yml`,
`scripts/check-field-app-parity.mjs`) reads it when a pull request changes
`android.release` or `ios.release`.

From 1.4.0 on, a release PR fails when:

- the table has a feature that is `yes` on one app and `no` on the other,
  or a `limit` with no reason; or
- the release would leave the two apps more than one minor apart. The app
  that moves to a new minor must land on the other app's major.minor, or
  be the first to move while the other sits on the previous minor. The
  patch number may differ.

The two files may change in one PR or in two. The first PR leads and the
second matches, so neither waits on the other. Releases below 1.4.0 are
never blocked.

What it cannot catch:

- **A feature nobody put in the table.** The check reads the table, not
  the code. Whoever adds a user-facing feature adds its row.
- **A `yes` that is not true.** A row is only as good as the person who
  set it. A screen with a string but no way to reach it still gets marked
  `yes` by mistake. The rule in the table file is that a user must be able
  to do the thing.
- **A feature that works differently on the two apps**, such as a behaviour
  or wording difference. The table has one cell per app, not a spec.
- **A change to the two release files made by something else** than a
  pull request, such as a direct push by an admin. It still runs on main
  and shows red, but it cannot stop a merge that already happened.
- **A release that bypasses the files**, such as a tag pushed by hand.

The same check also runs in `mobile-release-tag.yml` on the merged commit,
before any tag is made, so a push that skipped the pull request cannot tag a
release around it. A tag pushed by hand still bypasses it.

There is no override, and patch releases are checked too. An urgent fix for
one app cannot go out while the table has a gap, because a release is only
tagged from main, and Android refuses a tag that is not on main. Closing the
gap, or an honest `limit` with a reason, is the way through. If that ever
blocks a real emergency, it is a decision for the maintainer, not a switch
in the check.

The one-app reminder on pull requests is a notice on the run page, not a
comment and not a failure.

## Features

| Feature | Android | iOS | Platform limit |
|---|---|---|---|
| Sign in to a portal (PKCE) and saved portals | yes | yes | |
| Entry screen with the aerial photo, one Sign in button, Scan a QR code, Try the public demo, and Welcome back with Continue for a saved portal | yes | yes | |
| Sign-in goes straight to the portal's required identity provider, with an emergency local sign-in and plain words for a refused password sign-in | yes | yes | |
| Portal address set by device management (managed app configuration), with an optional lock | yes | yes | |
| Clear a removed account's data on a managed phone (confirmed twice, unsent work held, two switches off by default) | yes | yes | |
| Collections list with search and previews | yes | yes | |
| Open a collection from a link or QR code | yes | yes | |
| Form-first start screen for a collection | yes | yes | |
| Map with basemaps, layer on/off memory and legend | yes | yes | |
| Records in view list | yes | yes | |
| Feature details sheet | yes | yes | |
| Unsent count at sign-out and in Account includes sent records whose photos still wait | yes | yes | |
| About screen with the license, source link and open-source notices | yes | yes | |
| Drafts button in the map header and the draft preview on the map (centred on the draft, its shape drawn, its answers, Continue or Discard) before a draft with a place opens | yes | yes | Both open it from the drafts button in the map header, and Android also from the collection page |
| "Still preparing the map" note when a map opens slowly | yes | yes | |
| Note on waiting records when a send pass times out and is retried | yes | yes | |
| Related records shown on a parent's details | yes | yes | |
| Open a child record from its parent, with Back to parent | yes | yes | |
| Scan to find (barcode or QR asset lookup) | yes | yes | |
| Navigate to a feature (distance and direction) | yes | yes | |
| Capture a point, line or area on the map | yes | yes | |
| Streaming capture (record a line or area as you walk) | yes | yes | |
| Move a feature and edit its vertices | yes | yes | |
| Measure length and area | yes | yes | |
| Confirm location after capture | yes | yes | |
| Undo bar after a capture | yes | yes | |
| GPS accuracy requirement, warning and review flag | yes | yes | |
| Fix averaging | yes | yes | |
| Forms with all question types, repeats and signature | yes | yes | |
| Each layer uses the form its collection binds to that layer (layerForms first, null meaning no custom form, then the older binding by layer key); the same rule as `boundFormFor` in shared-types | yes | yes | |
| The phone asks the portal what the account may do in each collection at the start of a sync, and only an answer changes anything (a refusal, no answer or a slow one changes nothing) | yes | yes | |
| Slider, star rating, likert and NPS questions answered on the phone | yes | yes | |
| Consent, name and address questions answered on the phone | yes | yes | |
| Saved utility networks listed with size and Remove on the Account screen; removing a collection takes its network along unless told not to (and says when another collection keeps it) | yes | yes | |
| Photos, signatures, audio and files answered inside a repeating group's entries | yes | yes | |
| A choice question whose pick list is not on the phone fetches it when the form opens (online), and otherwise says in plain words that the list was not downloaded | yes | yes | |
| Collections and utility network lists read to the end, a page at a time, with nothing tidied up after a partial list | yes | yes | |
| A form says up front which required question the phone cannot answer, and after Submit which optional ones were left blank | yes | yes | |
| A wrong or unknown portal address gets a plain sentence, not the system's error text | yes | yes | |
| Date and time questions that name the question to a screen reader and store nothing until picked | yes | yes | |
| Photo capture with an open camera that stays open between shots, flash, and Retake for the last shot | yes | yes | |
| Photo from the gallery (up to 50 at a time), viewer, delete and "other photos" | yes | yes | |
| Audio and file attachments | yes | yes | |
| Remove a stored file from a question while editing a record | yes | yes | |
| Barcode scan into a form field | yes | yes | |
| Voice entry and hands-free points | yes | yes | |
| Hands-free voice screen: one status, the words heard as they are said, the answered question highlighted, a tall form, "Saved. Point N" | yes | yes | iPhone: the form is a full screen cover, so it is already tall; the lit question, "Next question" outline and "Saved. Point N" show on the form and the map bar |
| Tap mode | yes | yes | |
| Collection page as status tiles (To send, Drafts, My submissions, Open on the map, Offline areas, Tap mode) with notices for offline, refused photos and no right to add | yes | yes | On a form collection with a map, Open on the map is a tile; on a map collection it is the main button |
| Admin switches for voice capture and track logs, and the managed `voice` and `track_logs` keys | yes | yes | On iPhone speech is always recognized on the phone, so `on` and `on_device` are the same |
| Network tracing on the collection map | yes | yes | |
| Own-edit window and edit access rules | yes | yes | |
| Drafts chip on each collection in the list | yes | yes | |
| Notice on a record about the own-edit window (time left, or closed) | yes | yes | |
| Delete a record with related-record warning | yes | yes | |
| Draft forms that resume | yes | yes | |
| Record sent before its photos | yes | yes | |
| Outbox with send mode, Undo hold and rescue export | yes | yes | |
| Offline areas, shared basemaps and one-step phone download | yes | yes | |
| Storage screen in Account | yes | yes | |
| Left-handed controls, theme and screen-on setting | yes | yes | |
| Remove a collection from the phone (confirm, space freed) | yes | yes | |
| A draft of a removed collection says why it cannot open and offers the download | yes | yes | |
| Outbox conflict re-apply, summary line and server-state rows | yes | yes | |
| Unsent counts in the map header and collection lists | yes | yes | |
| Pick up an unfinished shape after the app was closed | yes | yes | |
| An unfinished edit of a record is kept after the app closes, with its new files, and comes back when the record is opened again | yes | yes | |
| Snap the placing pin to features and the shape being drawn | yes | yes | |
| Location and instruments screen (satellites, HDOP, corrections) | yes | yes | On iOS, satellites, HDOP and corrections show only with an external receiver, because iOS does not report them for the phone's own GPS |
| Track log with recent tracks and GPX share | yes | yes | |
| External GNSS receiver that feeds the position | yes | yes | iOS connects over Bluetooth LE; Android uses classic Bluetooth serial or USB |
| Classic Bluetooth serial or USB receiver link | yes | limit | iOS needs MFi hardware for classic Bluetooth and has no USB serial; iOS uses Bluetooth LE instead |
| Low battery notice while collecting or streaming | yes | yes | |
| Share diagnostics and the storage legend in Account | yes | yes | |
| Send on a schedule while the app is closed | yes | limit | iOS has no job that runs on a clock or the moment a connection returns. It asks for a background slot (BGProcessingTask) and iOS chooses the time; the app also sends when opened or when the network returns |
| Search in long choice lists (more than 7 choices) | yes | yes | |
| Plus and minus buttons on small-range whole-number questions | yes | yes | |
| Zoom plus and minus buttons on the map | yes | yes | |
| Progress notifications for downloads, streaming, tracks and voice | yes | limit | iOS has no foreground-service notifications and shows the location arrow or the orange mic dot instead |
| Ask for notification permission before an offline download | yes | limit | iOS has no foreground-service notifications to ask about |
| Gallery save hint | yes | limit | The hint is about Android's gallery behaviour and does not apply on iOS |
| Tap the map while placing to bring that spot under the cross | yes | yes | |
| Switch collection from the map title menu | yes | yes | |
| Sign-out dialog and Account say how many edits are unsent | yes | yes | |
| Sign-out dialog also says how many unfinished drafts stay on the phone | yes | yes | |
| GPS chip names the receiver after the accuracy and word | yes | yes | |
| Related cards say "None yet." and mark unsent rows "Not sent", with translated Add and For words | yes | yes | |
| Related records of a collection that is not downloaded, read from the portal | yes | yes | |
| New-record form has a quiet Save draft; an edit is titled "Edit {name}" with a Save changes button | yes | yes | Save draft and Close both keep the draft, close the form and say "Draft saved" (a bar on iOS, a toast on Android); an empty form says nothing |
| Averaging says what to do when every fix is worse than the limit | yes | yes | |
| A failed send tries again by itself while the app is open, from 30 s, doubling | yes | yes | |
| Queue manifest posted so the phone shows in Admin > Field queues | yes | yes | |
