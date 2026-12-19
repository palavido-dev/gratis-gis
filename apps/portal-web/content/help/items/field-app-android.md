---
id: items-field-app-android
title: Install the Android field app
seoTitle: "Install the GratisGIS Field Android app from a GitHub download"
summary: Sideload the beta GratisGIS Field APK from GitHub Releases, allow installs from your browser, sign in, and keep the app up to date with Obtainium.
category: android
order: 2
complexity: basic
tags:
  - field
  - android
  - apk
  - offline
related:
  - android-overview
  - android-first-collection
  - items-data-collection
---

GratisGIS Field is the Android app for data collection. **It is in
beta.** It is not on the Google Play Store yet, so you install it from
a file, which is called sideloading. The file is
signed, which means Android will accept every later update only if it
comes from the same source. On an iPhone or iPad, install GratisGIS Field
from the App Store. On a computer, use the web field app; see [Data collection](/help/items/data-collection).

## Install it

1. On the phone, open the project's releases page in Chrome:
   `https://github.com/palavido-dev/gratis-gis/releases`. Releases for
   the app are named **GratisGIS Field** followed by a version, such
   as "GratisGIS Field 0.1.3". Portal releases on the same page are a
   different thing.
2. Under **Assets**, tap the file ending in `-universal.apk`. It works
   on every phone. Most recent phones can instead use the smaller
   `-arm64-v8a.apk`, which is the same app built for their processor;
   if it will not install, use the universal one. Ignore the
   `armeabi-v7a` and `x86_64` files unless you know you need them. Accept the warning that this type of file can harm
   your device; the file is signed, and the checksum file next to it
   lets you verify the download.
3. When the download finishes, tap **Open**. Android asks you to allow
   Chrome (or whichever app you used) to install apps. Turn on **Allow
   from this source**, go back, and tap **Install**.
4. Open **GratisGIS Field**.

Wording varies by phone maker. If the phone says it blocks installs
from this source, the setting is **Install unknown apps** (Settings,
Apps, Special access), and it is allowed per app, for the browser or
file manager you opened the file with. You can turn it off again after
installing.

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

Each release lists a checksum file named like
`gratisgis-field-0.1.3-SHA256SUMS.txt`. On a computer, run
`sha256sum gratisgis-field-0.1.3-universal.apk` (on Windows,
`certutil -hashfile <file> SHA256`) and compare it with the line for
that file.

## Next

[Your first collection on the phone](/help/android/first-collection)
walks through signing in and downloading a collection.
