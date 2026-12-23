# Company-managed phones

This page is for the people who run an organization's phones. It covers pointing the Android and iOS field apps at your portal from device management, and what the apps do (and never do) on a managed phone.

## Getting the apps onto managed phones

- iOS: add the app from the App Store through Apps and Books (volume purchase) in your device management, and assign it to the devices or users.
- Android: approve the app in managed Google Play and assign it. Sideloaded APKs are not needed.

## Setting the portal address

Both apps read the same two settings from managed app configuration.

| Key | Type | What it does |
|---|---|---|
| `portal_url` | string | The portal address, for example `https://gis.example.org`. A bare host name means https. The address must be https. Plain http is ignored, even to a private address, because the setting reaches every phone. A value that is not usable is ignored. |
| `lock_portal_url` | boolean | When true, the address cannot be changed on the phone. The sign-in screen shows the address instead of a box, the QR scan and the saved portals list are hidden, and a collection link for another portal is refused. A lock without a `portal_url` does nothing. |

### Intune

- iOS: Apps, Add the app, then an App configuration policy for managed devices. Choose "Enter XML data" or the configuration designer, and add the keys `portal_url` (string) and `lock_portal_url` (boolean).
- Android: an App configuration policy for managed devices, using the configuration designer. The app publishes both keys with their names and descriptions, so they appear as fields (Portal address, Lock the portal address) in Intune and in any other console that reads managed Google Play restrictions.

### What the phone does

- With only `portal_url`, the address is filled in on the sign-in screen once per value you set. The person can still change it. Changing the value later fills it in again.
- With the lock, the phone only ever talks to that portal. If the phone was signed in to another portal, that session is signed out and the sign-in screen opens on the managed address (see the unsent work rule below). Records and unsent work on the phone are not deleted by an address change; they stay under their own account.
- If a phone is signed in to another portal when the lock arrives and has unsent work for it, it does not switch silently. It shows a short notice, which the person can close (it comes back each time the app is opened), saying how many changes are waiting to send and, if any, how many forms are unfinished. The main button is Send now, or Sign in again to the old portal if that sign-in expired. Under More options the person can open their unsent work to finish drafts and fix refused records, save a copy to a file, or switch anyway after a confirmation that says how many changes stay on the phone and can't be sent to the new portal. The phone moves on its own once nothing is waiting. Nothing is deleted whichever way it ends: unsent work stays on the phone under its own account. If the old portal cannot be reached, the phone stays signed in and the notice says so. The decision is made by the work on the phone for the old portal, not by whether the person is signed in, so an expired sign-in, or an app restart while the switch is held, still shows the notice (with Sign in again). A phone with nothing unsent moves at once.
- The apps check the setting each time they are opened or brought to the front, so a change in the console takes effect without reinstalling.
