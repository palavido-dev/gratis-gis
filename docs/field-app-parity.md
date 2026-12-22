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
hardware, and iOS has no USB serial), so the receiver row is a platform limit
on iOS. Android has no Bluetooth LE link. Whether iOS gets a Bluetooth LE
receiver is not decided yet. If it is built, flip that row to `yes` on iOS and
check whether Android needs the same.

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
| Collections list with search and previews | yes | yes | |
| Open a collection from a link or QR code | yes | yes | |
| Form-first start screen for a collection | yes | yes | |
| Map with basemaps, layer on/off memory and legend | yes | yes | |
| Records in view list | yes | yes | |
| Feature details sheet | yes | yes | |
| Related records shown on a parent's details | yes | yes | |
| Open a child record from its parent, with Back to parent | yes | no | |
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
| Date and time questions that name the question to a screen reader and store nothing until picked | yes | no | |
| Photo capture with an open camera, flash and zoom | yes | yes | |
| Photo from the gallery, viewer, delete and "other photos" | yes | yes | |
| Audio and file attachments | yes | yes | |
| Remove a stored file from a question while editing a record | yes | no | |
| Barcode scan into a form field | yes | yes | |
| Voice entry and hands-free points | yes | yes | |
| Tap mode | yes | yes | |
| Network tracing on the collection map | yes | yes | |
| Own-edit window and edit access rules | yes | yes | |
| Drafts chip on each collection in the list | yes | no | |
| Notice on a record about the own-edit window (time left, or closed) | yes | no | |
| Delete a record with related-record warning | yes | yes | |
| Draft forms that resume | yes | yes | |
| Record sent before its photos | yes | yes | |
| Outbox with send mode, Undo hold and rescue export | yes | yes | |
| Offline areas, shared basemaps and one-step phone download | yes | yes | |
| Storage screen in Account | yes | yes | |
| Left-handed controls, theme and screen-on setting | yes | yes | |
| Remove a collection from the phone (confirm, space freed) | yes | no | |
| Outbox conflict re-apply, summary line and server-state rows | yes | no | |
| Unsent counts in the map header and collection lists | yes | no | |
| Pick up an unfinished shape after the app was closed | yes | no | |
| Snap the placing pin to features and the shape being drawn | yes | no | |
| Location and instruments screen (satellites, HDOP, corrections) | yes | no | |
| Track log with recent tracks and GPX share | yes | no | |
| External GNSS receiver that feeds the position | yes | limit | Android uses classic Bluetooth serial or USB, and iOS can do neither (classic Bluetooth needs MFi hardware, no USB serial). Bluetooth LE on iOS is not decided yet; if it is built, this row becomes yes |
| Classic Bluetooth serial or USB receiver link | yes | limit | iOS needs MFi hardware for classic Bluetooth and has no USB serial; iOS uses Bluetooth LE instead |
| Low battery notice while collecting or streaming | yes | no | |
| Share diagnostics and the storage legend in Account | yes | no | |
| Send on a schedule while the app is closed | yes | no | |
| Search in long choice lists (more than 7 choices) | yes | no | |
| Plus and minus buttons on small-range whole-number questions | yes | no | |
| Zoom plus and minus buttons on the map | yes | no | |
| Progress notifications for downloads, streaming, tracks and voice | yes | limit | iOS has no foreground-service notifications and shows the location arrow or the orange mic dot instead |
| Ask for notification permission before an offline download | yes | limit | iOS has no foreground-service notifications to ask about |
| Gallery save hint | yes | limit | The hint is about Android's gallery behaviour and does not apply on iOS |
