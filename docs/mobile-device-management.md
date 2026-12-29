# Company-managed phones

This page is for the people who run an organization's phones. It covers pointing the Android and iOS field apps at your portal from device management, and what the apps do (and never do) on a managed phone.

## Getting the apps onto managed phones

- iOS: add the app from the App Store through Apps and Books (volume purchase) in your device management, and assign it to the devices or users.
- Android: approve the app in managed Google Play and assign it. Sideloaded APKs are not needed.

## Setting the portal address

Both apps read the same settings from managed app configuration.

| Key | Type | What it does |
|---|---|---|
| `portal_url` | string | The portal address, for example `https://gis.example.org`. A bare host name means https. The address must be https. Plain http is ignored, even to a private address, because the setting reaches every phone. A value that is not usable is ignored. |
| `clear_on_revoke` | boolean | Default false. When true, and the portal confirms the account was disabled or deleted, the phone clears its copies of that account's data. See "When access is removed" below. Only counts when `portal_url` is also set. |
| `clear_unsent_on_revoke` | boolean | Default false. Needs `clear_on_revoke`. Also clears work that was not sent, after the person has saved it to a file or tapped Done, and after 14 days at the latest. |
| `voice` | string | `on`, `on_device` or `off`. A limit on voice capture on this phone. It can only be stricter than the portal's own setting. See [field-app-switches.md](./field-app-switches.md). |
| `track_logs` | boolean | `false` turns track logs off on this phone, which can only be stricter than the portal's own setting. Tracks already recorded are kept until they are sent. |
| `allow_gallery_copy` | boolean | Default true. `false` stops the app copying photos to the phone's own gallery and hides the "save photos to the gallery" switch, on both phones. Copies already in the gallery stay there. |
| `lock_portal_url` | boolean | When true, the address cannot be changed on the phone. The sign-in screen shows the address instead of a box, the QR scan and the saved portals list are hidden, and a collection link for another portal is refused. A lock without a `portal_url` does nothing. |

### Intune

- iOS: Apps, Add the app, then an App configuration policy for managed devices. Choose "Enter XML data" or the configuration designer, and add the keys `portal_url` (string) and `lock_portal_url` (boolean).
- Android: an App configuration policy for managed devices, using the configuration designer. The app publishes both keys with their names and descriptions, so they appear as fields (Portal address, Lock the portal address) in Intune and in any other console that reads managed Google Play restrictions.

### What the phone does

- With only `portal_url`, the address is filled in on the sign-in screen once per value you set. The person can still change it. Changing the value later fills it in again.
- With the lock, the phone only ever talks to that portal. If the phone was signed in to another portal, that session is signed out and the sign-in screen opens on the managed address (see the unsent work rule below). Records and unsent work on the phone are not deleted by an address change; they stay under their own account.
- If a phone is signed in to another portal when the lock arrives and has unsent work for it, it does not switch silently. It shows a short notice, which the person can close (it comes back each time the app is opened), saying how many changes are waiting to send and, if any, how many forms are unfinished. The main button is Send now, or Sign in again to the old portal if that sign-in expired. Under More options the person can open their unsent work to finish drafts and fix refused records, save a copy to a file, or switch anyway after a confirmation that says how many changes stay on the phone and can't be sent to the new portal. The phone moves on its own once nothing is waiting. Nothing is deleted whichever way it ends: unsent work stays on the phone under its own account. If the old portal cannot be reached, the phone stays signed in and the notice says so. The decision is made by the work on the phone for the old portal, not by whether the person is signed in, so an expired sign-in, or an app restart while the switch is held, still shows the notice (with Sign in again). A phone with nothing unsent moves at once.
- The apps check the setting each time they are opened or brought to the front, so a change in the console takes effect without reinstalling.

## When access is removed

Both switches are off unless you turn them on in the managed configuration, and neither does anything on a phone that has no managed `portal_url`. A phone someone installed from the store on their own is never cleared.

### What triggers it

Only the portal itself saying the account is gone, seen twice at least ten minutes apart:

- an API answer with the code `account_disabled` or `account_deleted`, or
- the sign-in server refusing a refresh with exactly `User disabled`.

Both sightings must be about the same account. A sighting is forgotten when that person signs out, when anyone signs in, when the address changes, and when the portal answers normally again, so an old sighting can never let one later answer confirm at once.

A deleted person does not show up through the sign-in server: once their account is gone Keycloak says "Offline user session not found", which the app treats like any other ended session and clears nothing. Deletion clears a phone only through an API answer with `account_deleted`, which the portal gives while the person's access token is still valid. If you need a deleted account's phone cleaned for certain, disable the account first, give the phone a chance to connect, then delete it.

Nothing else counts. An expired or idled-out sign-in, a session signed out everywhere, no network, a timeout, a server error (5xx), a rate limit (429), a 401 without the code, or a changed portal address never clears anything. A person who was offline for weeks comes back with everything intact. If the account is switched back on between the two looks, the first sighting is forgotten.

### What happens

With `clear_on_revoke` on, the phone clears the downloaded layers, records, offline maps, previews and caches of that one account on that one portal. Other accounts and portals on the same phone are not touched.

If the app is stopped partway through, for example by the phone running out of battery, it finishes the clear the next time it opens, before anything else. Nothing is left half done and nothing unsent is lost.

Work that was not sent (records, drafts and photos) is held, not cleared. When several people used the phone and more than one account is removed, each account's held work has its own entry on the sign-in screen. The sign-in screen says how many records, drafts and photos are being held, and offers Save a rescue file and Done. If the account is enabled again and the person signs in, the held work sends normally.

With `clear_unsent_on_revoke` also on, the held work is removed when the person taps Done, or after 14 days if they do not.

### Things to decide before you turn this on

- A person whose account was disabled can still save their own unsent records and photos to a file from the phone, because that file is made from what is on the phone and does not need the portal. If that is not acceptable for your organization, turn on `clear_unsent_on_revoke` so the held work is removed after the person is done or after 14 days, and use your device manager's own wipe for a phone you need cleared at once.
- A phone that never reaches the portal never learns that the account was removed. The phone's own remote wipe from your device manager covers a lost phone. This setting is the app level clear for a phone that still connects.
- Photos a person saved to the phone's own gallery, outside the app, are not touched. To keep new photos out of the gallery in the first place, set `allow_gallery_copy` to false.
- The setting is read when the app starts, so a change takes effect the next time the app is opened.
