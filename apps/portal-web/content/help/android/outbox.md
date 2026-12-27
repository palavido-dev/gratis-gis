---
id: android-outbox
title: The Outbox and syncing
seoTitle: "The Outbox: send, retry and resolve conflicts in the GratisGIS Field app"
summary: How edits queue on the phone, when they send, what Waiting, Sending, Failed and Conflict mean, and how to resolve a conflict.
category: android
order: 9
complexity: basic
tags:
  - field
  - android
  - sync
  - outbox
  - beta
related:
  - android-collections
  - items-data-layer
---

Every add, edit and delete you make is saved on the phone first and
queued in the **Outbox**. Nothing is lost if the signal drops or the
app is closed. Queued work is sent when there is a connection.

Open it from **More** on the map, or tap the chip showing how many
edits are waiting.

![The Outbox with rows in each state](/help/android/outbox-four-states-top.png)

A sentence at the top sums up what is waiting on this device, for
example "Waiting on this device: 2 waiting and 1 needs you." When all
is sent it says "Everything on this device has been sent." If **Sync
now** is off, a line says why: you are offline, or something needs you
first.

## Row states

Each row says what was done (**Added**, **Edited** or **Deleted**), to
which layer and when.

- **Waiting**: in the queue. It goes by itself when you are online.
- **Sending**: on its way.
- **Failed**: the portal refused it, or it could not be sent. The row
  shows the reason. **Retry** tries again. If the portal refused it,
  **Discard** removes it (tap twice to confirm).
- **Conflict**: someone else changed the feature before your edit
  arrived. These are under **Needs you**.

### When a file is missing from the phone

Now and then a record names a photo or file that is no longer on the
phone. The app does not send the record without it behind your back. The row fails with a note that the
file is missing on this phone, and shows **Send without the missing
file**.

Tap it and the app lists the questions that will lose their file, for
example "These questions lose their file: Site photo. The rest of the
record is sent." Tap **Send** to go on. Only that one record is changed,
and every other answer is kept. If you would rather look for the file
first, leave the row as it is.

A photo the portal refuses (for example, the layer has attachments
turned off) is listed under **Photos the portal refused**, with the
reason. **Retry** puts it back in line. **Discard** deletes it from the
phone (tap twice to confirm). It counts in the summary until you decide.

**Sync now** sends everything waiting. Sending also happens in the
background when a connection returns. A form's record goes up first and
its photos follow it, so a photo that fails does not hold the record back.
(A portal that is a few versions old, or a form with a required photo
question, still sends the photos first.) Photos added to the record itself
(its attachments) follow the record too.

## Resolving a conflict

![A conflict showing your edit and what is on the server](/help/android/outbox-conflict.png)

A conflict row shows **Your edit** beside **On the server now**, field
by field. Choose:

- **Re-apply** to overwrite the live feature with your edit. For a
  deleted or missing feature it explains what will happen (recreate it,
  delete it, or clear the row), and asks you to confirm.
- **Discard** to drop your edit and keep what is on the server.

If someone edits it again in the meantime you are told, and can review
the new version.

## Empty Outbox

![An empty Outbox](/help/android/outbox-empty.png)

## If you sign out

Signing out warns you if edits are waiting, and says how many unfinished
drafts stay on the phone under your account. Sending needs you to be
signed in, and signing in again needs a connection.
