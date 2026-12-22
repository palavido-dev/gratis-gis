---
id: android-gps-and-receivers
title: GPS, receivers and track logs
seoTitle: "GPS accuracy, external receivers and track logs in the GratisGIS Field app"
summary: The Location and instruments screen, the phone GPS, pairing an external receiver (untested), recording a track log, and saving battery.
category: android
order: 10
complexity: intermediate
tags:
  - field
  - android
  - gps
  - gnss
  - beta
related:
  - android-adding-features
---

Open **More** on the map, then **Location and instruments**.

![Location and instruments](/help/android/location-instruments.png)

## The phone's GPS

By default the app uses the phone's own location. The screen shows
**Phone GPS** with the accuracy in metres, and the number of satellites
when the phone reports it. The accuracy is also stored with a point when
the layer has columns for it, such as `h_accuracy`. The portal's
[Data collection](/help/items/data-collection) page lists the column
names.

## External receivers (not tested yet)

A Bluetooth or USB GNSS receiver can replace the phone's position.
**This has not been tested on hardware yet.** Use it knowing that.

1. Pair a Bluetooth receiver in Android's system settings first. A USB
   receiver shows up when plugged in.
2. Under **Receivers**, allow Bluetooth access when asked, then tap
   **Use** beside the receiver. **Refresh** looks again.
3. The screen shows the connection, satellites, accuracy, HDOP and PDOP,
   and the age of corrections. Until it sends a position, the phone's
   GPS is used. If it cannot connect it keeps trying.

**Stop using** returns to the phone's GPS.

### On an iPhone

The iPhone app can use an external receiver too, but only one that connects
over Bluetooth LE with a standard serial service (Nordic UART or HM-10
style). It has not been tried with real hardware yet, so test yours before
you rely on it. Receivers that need Bluetooth Classic or USB do not work on
an iPhone, because iOS does not let an app open them. Trimble, Eos and Bad
Elf units do not connect directly today.

Open **Location and instruments**, tap **Search for receivers**, then choose
yours. The app asks for Bluetooth access the first time.

## Track log

**Track log** records your route, and keeps recording with the screen off.
While it runs a notification shows the point count and the distance so far,
with a **Stop** button. Allow location first.

Finished tracks appear under **Recent tracks**, each with **Share GPX**
so you can send the file to another app or computer.

## Saving battery

The app reads GPS less often when you are not placing a feature. At 20%
charge or less (and not charging) a battery notice shows on the map, in red
at 10%. If edits are waiting it says **Send what you have**. **Keep the screen on** in Account is off by
default because it uses more battery.
