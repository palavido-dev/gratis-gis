# Field test: GratisGIS Field on a real phone

About 15 minutes. You need an Android phone (Android 9 or newer), your own
GratisGIS portal that the phone can reach (for example over Tailscale), an
account on it, and a data collection set up with at least one point layer
(ideally with a form that has a photo question), one line layer and one
polygon layer. Do this outside if you can, so the GPS has a sky.

The app is not on the Play Store. It installs from the signed file on the
GitHub release.

**Before the public tag:** the person tagging runs the release workflow by
hand first (Actions, Android release, Run workflow, version `0.2.0`, from
main) and does this whole script with the APK from that dry run. It is
built and minified exactly like the tag, and has the same version, so the
tagged APK installs over it. If something breaks, nothing public needs a
0.2.1. Only push the tag once the script passes on that APK.

Write down anything that goes wrong, with what you tapped and what you
saw. Screenshots help. A step that works needs no note.

## 1. Install (2 minutes)

1. On the phone, open the release page
   (github.com/palavido-dev/gratis-gis, Releases, the `android-v0.2.0`
   one) and download `gratisgis-field-0.2.0-universal.apk`.
2. Open the file. If the phone says it blocks installs from this source,
   allow it for the browser you used, then open the file again.
3. Open GratisGIS Field.

Check: the app opens on a sign-in screen. If you have the SHA256SUMS file
from the release, the sum for the APK matches.

## 2. Sign in (2 minutes)

1. Type your portal address (https://...) and tap Sign in.
2. The browser opens. Sign in with your usual account.
3. You land back in the app on the Collections tab.

Check: your name shows as signed in, and your collections are listed.

## 3. Download a collection (2 minutes)

1. Tap the collection you will work in.
2. Tap Download for offline use. Wait until it says Downloaded, with the
   number of layers and features.
3. Tap Open on the map.

Check: the map shows the collection's layers. The Add button (+) is on
the right.

## 4. Go offline and collect (6 minutes)

1. Turn on airplane mode. Turn Wi-Fi back off if the phone switched it
   on. The map may lose its online basemap; that is expected, and inside
   an offline area the offline basemap stays.
2. Nothing asks for location until you use it: tap the banner at the top
   (it says location is off) or the My location button, and allow it. Wait
   until the banner shows a GPS accuracy in metres.
3. A point with a photo. Tap +, pick a point layer, then My location (or
   move the map and use the Crosshair). Fill in the form. For the photo
   question tap Add photo, allow the camera, take a photo, tap Done.
   Tap Submit.
4. A line. Tap +, pick a line layer. Walk a few metres and tap Vertex at
   my location three or four times. Tap Finish. Fill in the form and
   Submit.
5. A polygon. Tap +, pick a polygon layer. Place four or more vertices
   around a small area. Tap Finish. Submit.
6. A draft. Tap + again and place a point, type one answer in the form,
   then press the phone's Back button. Nothing should be asked. Open the
   Collections tab, tap the collection: the draft is listed. Tap it to
   carry on, then Submit.
7. Open the Outbox tab.
8. Scan to find (needs a printed or on-screen QR or barcode). In a point
   layer's form, fill the barcode question by scanning a code and submit.
   Open the map's More menu and tap Scan to find. Scan the same code: the
   map zooms to that feature and opens its details. Scan a code nothing
   carries: it says nothing was found and offers Add new feature, which
   starts a placement and opens its form with the code already in the
   barcode question. Try it once on a collection you have not
   downloaded (online), too: it asks the portal and finds the same feature.
9. Still in airplane mode, swipe the app away from the recent apps list and
   open it again.

Check: the Outbox lists your four records as waiting (the point, the line,
the polygon and the draft point), and the tab shows a badge with the count.
The new features are drawn on the map. After step 9 the app is still signed
in, and the collection, the Outbox rows and the map are all still there.

## 5. Reconnect and send (2 minutes)

1. Turn airplane mode off and wait for a connection.
2. In the Outbox tab tap Sync now.

Check: the records leave the Outbox and it ends empty. A record the
portal refuses stays with its reason; note the reason.

## 6. Look at it in the portal (2 minutes)

1. On a computer (or the phone's browser), open the same collection in the
   portal and look at the layers.
2. Find your point, line and polygon. Open the point.

Check, in the portal:

- the point is where you stood, within the GPS accuracy the banner showed;
- the line and polygon have the vertices you placed, and the point you
  finished from the draft is there too;
- the form answers are there, and the point has its photo;
- nothing is doubled: each record appears once.

## Report

Say in the thread: the phone model and Android version, the portal's
address style (Tailscale, public), which steps passed, and anything from
the notes. A pass is: every check above holds. Then it is fine to tell
Pedro.
