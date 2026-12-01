---
id: items-field-app-android
title: Install the Android field app
seoTitle: "Install the GratisGIS Field Android app from a GitHub download"
summary: Download the signed GratisGIS Field APK, allow installs from your browser, sign in with your portal address, and keep the app up to date with Obtainium.
category: items/field-and-forms
order: 36
complexity: basic
tags:
  - field
  - android
  - apk
  - offline
related:
  - items-data-collection
---

GratisGIS Field is the Android app for data collection. It is not on
the Google Play Store yet, so you install it from a file. The file is
signed, which means Android will accept every later update only if it
comes from the same source. Use the web field app instead if you are on
an iPhone or a computer; see [Data collection](/help/items/data-collection).

## Install it

1. On the phone, open the project's releases page in Chrome:
   `https://github.com/palavido-dev/gratis-gis/releases`. Releases for
   the app are named **GratisGIS Field** followed by a version, such
   as "GratisGIS Field 0.2.0". Portal releases on the same page are a
   different thing.
2. Under **Assets**, tap the file ending in `-universal.apk`. It works
   on every phone. Accept the warning that this type of file can harm
   your device; the file is signed, and the checksum file next to it
   lets you verify the download.
3. When the download finishes, tap **Open**. Android asks you to allow
   Chrome (or whichever app you used) to install apps. Turn on **Allow
   from this source**, go back, and tap **Install**.
4. Open **GratisGIS Field**.

Android 9 or newer is required.

## Sign in

The app asks for your portal address, the same one you type in a
browser, for example `https://gis.example.org`. It then opens your
portal's normal sign-in page. When you finish, it returns to the app.
Your portal must be reachable over HTTPS with a certificate the
phone trusts.

## Update it

Android installs an update over the old one as long as the file is
signed with the same key, and your collected data stays on the phone.
Two ways to get updates:

- **By hand.** Visit the releases page now and then and install the
  newer `-universal.apk` the same way.
- **Automatically, with Obtainium.** Obtainium is a free app that
  watches a GitHub project and installs new releases for you.
  Install it from its own page (`github.com/ImranR98/Obtainium`),
  choose **Add app**, and paste
  `https://github.com/palavido-dev/gratis-gis`. Because the repository
  also publishes portal releases, open **Additional options** and set
  the release title filter (a regular expression) to `GratisGIS Field`. Obtainium then offers
  each new app version.

The app does not check for updates itself, so it never contacts
GitHub on its own.

## Check the download (optional)

Each release lists a `SHA256SUMS` file. On a computer, run
`sha256sum gratisgis-field-0.2.0-universal.apk` (on Windows,
`certutil -hashfile <file> SHA256`) and compare it with the line for
that file.
