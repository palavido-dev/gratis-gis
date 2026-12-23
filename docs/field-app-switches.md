# Voice capture and track log switches

Two things in the Android and iOS apps are worth a deliberate decision on a company network: voice capture, which uses the microphone and a speech recognizer, and track logs, which record a person's position over time. An operator can limit both for every phone that signs in to the portal, and a device management console can limit them further on the phones it manages. Both apps follow the same rules.

## What each switch does

| Setting | Values | What the apps do |
| --- | --- | --- |
| `PORTAL_FIELD_VOICE` | `on` (default), `on_device`, `off` | `on`: voice capture works as it always has. `on_device`: speech is recognized only by the phone itself; if the phone cannot do that, voice is not offered. `off`: voice capture is not offered anywhere and the microphone is never opened for speech. |
| `PORTAL_FIELD_TRACK_LOGS` | `on` (default), `off` | `off`: the apps do not start a track log, and one that is recording is stopped. Tracks already recorded are not deleted; they stay on the phone and are sent as usual. |

Unset or empty means `on`, which is how the apps behaved before these settings existed. Set them on `portal-api` (the compose files pass them through from your `.env`). Words are not case sensitive.

A misspelled value stops the portal at startup with a message that names the setting and the allowed words. It never falls back to `on`, because a typo in a security setting should not quietly leave the thing it was meant to limit switched on.

## Where the phones read it

The setting is part of the portal's public answer at `GET /api/portal-info`, the same answer the apps already download and keep on the phone at sign-in:

```json
"fieldPolicy": { "voice": "on_device", "trackLogs": "off" }
```

Because the phone keeps it, the limits hold with no signal. The apps ask the portal again whenever they come back online and when they are opened, so a change reaches phones on their next refresh and not only at the next sign-in. If the portal cannot be reached, the phone keeps the last setting it was told. A portal that is older than this setting does not send it, and the apps then behave as they did before. A word an app does not recognize, from a newer portal, is treated as the strictest choice.

Each app says what is turned off, in plain words, on its Account screen under "Set by your organization", and the track log card on the Location screen says it has been turned off instead of showing a switch.

## Device management can only make it stricter

On managed phones, two more keys sit next to the portal address (see [mobile-device-management.md](./mobile-device-management.md)):

| Key | Type | What it does |
| --- | --- | --- |
| `voice` | string: `on`, `on_device`, `off` | A limit on this phone. The phone uses the stricter of this and the portal's setting. Blank means no limit. |
| `track_logs` | boolean | `false` turns track logs off on this phone. `true` or unset means no limit. |

A phone setting can never be looser than the portal. If the portal says `off`, a managed `on` changes nothing. A managed value that is not understood is read as the strictest choice, because whoever wrote it meant to limit something.

## The speech path

This is what happens to the voice on each platform, since "on device" means different things on the two.

- **iPhone.** The app asks the system for recognition that runs entirely on the phone (`requiresOnDeviceRecognition`) and refuses to start when the language pack for it is not installed. Audio is never sent to a server by the app. Because of that, `on` and `on_device` behave the same on iPhone.
- **Android.** The app uses the phone's on-device recognizer when the phone has one (Android 13 or later, with the English language pack downloaded). Otherwise it uses the system speech service, which on most phones is the Google app. The app asks that service to prefer offline recognition, but that is a request the service may ignore, and when it does not run offline it can send audio to Google's servers. The app does not control that. With `on_device`, the app never uses the system speech service: on a phone without an on-device recognizer, voice is not offered at all.

The voice switch covers voice capture only: speaking to fill in a form or add points. Forms can also have an audio question, which records a clip that is uploaded with the record as an attachment. Neither switch affects those clips. Whether to use audio questions is the form owner's choice; to keep all audio off the phones, do not use them.

If your rule is "audio never leaves the phone", set `PORTAL_FIELD_VOICE=on_device` (or `off`). Plain `on` leaves Android phones that lack an on-device recognizer using the system speech service.

## Turning it on or off

```
# .env
PORTAL_FIELD_VOICE=on_device
PORTAL_FIELD_TRACK_LOGS=off
```

Then restart `portal-api`. There is no admin screen for these yet; they are install settings.
