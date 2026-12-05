---
id: android-settings-and-feedback
title: Settings, limits and feedback
seoTitle: "GratisGIS Field settings, known limits and how to report a problem"
summary: The Account screen, storage, diagnostics, what the beta does not do, and how to report bugs and suggestions.
category: android
order: 11
complexity: basic
tags:
  - field
  - android
  - beta
related:
  - android-overview
---

## Account

On the Collections home tap **Account**.

![The Account screen](/help/android/account.png)

- **Signed in** shows who you are and the portal.
- **Storage on this device** shows what the app holds, as offline maps,
  data and forms, and waiting to send, with a breakdown per collection.
  Unsent edits and photos stay on the phone until they reach the portal.
- **Sign out** asks first, because signing in again needs a connection.

![Preferences](/help/android/account-preferences.png)

**Preferences**

- **Theme**: **Phone**, **Light** or **Dark**.
- **Keep the screen on** while the app is open. It uses more battery.
- **Left-handed controls** puts the buttons at the bottom left.
- **Snap to features**: the pin jumps onto nearby vertices and edges
  while you place.
- **Stricter GPS accuracy on this device**: a number of metres. Leave it
  empty for none. It is never looser than the collection's requirement.

## Diagnostics

**Share diagnostics** makes a text file about the app and the phone. It
holds nothing you collected, so you can send it when you report a problem.

## Languages

The app follows the phone's language: English, German, Spanish, French and
Brazilian Portuguese.

## Known limits of the beta

- Android only, and not on Google Play.
- Form-only collections without a map are not listed.
- Some form questions cannot be answered on the phone ("Fill this
  question on the web").
- External GNSS receivers are untested.
- The GPS accuracy warning is not shown inside the form's **Use my location** button yet.
- No offline sharing of changes between phones.

## Report a problem or suggest something

Feedback is welcome, especially bugs and ideas to make it easier to use.
Open an issue at
`https://github.com/palavido-dev/gratis-gis/issues` and include:

1. The app version (from the release you installed) and the phone model
   and Android version.
2. What you tapped and what you expected.
3. A screenshot, and the diagnostics file if you can.

Please leave out anything private from screenshots.
