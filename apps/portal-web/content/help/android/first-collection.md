---
id: android-first-collection
title: Your first collection on the phone
seoTitle: "Sign in and download a collection in the GratisGIS Field app"
summary: Sign in with your portal address, download a collection, and open it on the map, in about five minutes.
category: android
order: 3
complexity: basic
tags:
  - field
  - android
  - beta
related:
  - android-overview
  - android-collections
---

This walk-through takes about five minutes and ends with a
collection on your phone that works with no signal. The app is in
beta; see the [overview](/help/android/overview).

## 1. Sign in

![The sign-in screen with a portal address box](/help/android/signin.png)

1. Open **GratisGIS Field**.
2. Type your portal address in **Portal URL**, the same address you use
   in a browser, for example `https://gis.example.org`.
3. Tap **Sign in**. Your portal's normal sign-in page opens in the
   browser. Sign in the way you usually do.
4. When it finishes you land back in the app on the list of
   collections.

Signing in needs a connection. After that the app keeps you signed in,
including offline.

## 2. Download a collection

![The collection's page before it is downloaded](/help/android/loop-1-collection-not-downloaded.png)

The home screen lists every collection shared with you. A collection
that is **Not on this device yet** needs a download before you can add
features to it offline.

1. Tap the collection's card, then **Download for offline use**.
2. Wait for it to say **Downloaded**, with the number of layers and
   features.

![The collection's page after the download](/help/android/loop-2-collection-downloaded.png)

Do this on Wi-Fi before you leave. How big the download is depends on
how much data the collection holds; the free space on the phone is
shown on the offline areas screen.

## 3. Open the map

Tap **Open on the map**. The collection's layers draw on the map, and
the add button is in the thumb stack at the bottom right. Carry on with
[The map](/help/android/map) and [Adding features](/help/android/adding-features).

## If sign-in fails

- Check the address starts with `https://` and has no typing mistakes.
- The portal must use HTTPS with a certificate the phone trusts.
- If you reach the portal over a private network such as Tailscale,
  make sure it is connected before you tap **Sign in**.
