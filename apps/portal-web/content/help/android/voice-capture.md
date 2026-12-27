---
id: android-voice-capture
title: Voice capture
seoTitle: "Fill in forms and drop points by voice in the GratisGIS Field app"
summary: Speak answers into the form and watch them fill in, and run a hands-free session that drops points at your GPS position. What to say, what you will hear back, and what does not work yet.
category: android
order: 12
complexity: basic
tags:
  - field
  - android
  - voice
  - forms
  - beta
related:
  - android-forms
  - android-adding-features
  - android-gps-and-receivers
---

Voice capture lets you say answers instead of typing them. Your words go into
the same form you would fill in by hand, and each value appears on the screen
as you say it, so you can see it landed and tap it to correct it. It is meant
for work where your hands are busy, such as a transect, a tree survey or a walk
along a pipe.

Voice needs Android app 1.2 or later. The iPhone version in the App Store
(1.0.1) does not have it yet.

It is in beta. It works in English only for now, and it needs a phone that has
a speech recognizer. Where either is missing, the **Voice** button and the
hands-free menu entry do not appear. It works the same way in the Android and
the iPhone app; [On an iPhone](#on-an-iphone) lists the few differences.

## Saying answers in a form

Open a form for a new feature. A **Voice** button sits under the form's title.
Tap it, allow the microphone the first time, and start talking. Tap **Stop
voice** when you are done, or just leave the form.

The app listens for the words in your own form. It uses the names of the
questions and the entries of the pick lists, so each collection gets its own
vocabulary and nothing needs setting up.

You can say a question's name and then its value:

- "cover forty"
- "species coyote brush"
- "flowering yes"
- "height two point five"

You can say several in one breath: "cover forty height two point five".

You can also leave the name out when the value is clear. A number goes to the
first number question that is still empty, and a pick list entry goes to the
question whose list holds it ("coyote brush" fills Species). The app tells you
which question it chose, so a wrong guess is easy to hear and to fix.

Only questions that are showing and can be edited are filled by voice. Dates,
photos, signatures, locations and repeating groups stay on the screen.

## Commands

- **Done**, **save** or **submit** saves the record, the same as the button.
  The phone says "saved" once it has really saved. If the form refuses, for
  example because a required question is empty, it says "not saved" and names
  the question. Say it again after you fix it, and it answers every time.
- **Undo** or **scratch that** takes back the last spoken answer. If you changed
  that value by hand since, it tells you and leaves your change alone.
- **Reread**, **repeat** or **read back** reads out what the form holds now.
- **Pause** stops the app acting on what it hears, for when you are talking to
  someone. **Resume** starts again.

## What you hear back

A value you named and the app understood exactly gets a short beep, and the
value shows on the form. Anything the app had to guess is read aloud with its
question, so you can catch a wrong one: "Cover set to 40". A guess is a value
with no name, a slightly different spelling, or a second choice from the
recognizer.

Anything it could not use is also spoken, with the reason: "not understood,
cover forty forty, not a number, say it again". The app never stores a value it
is unsure about without saying so.

## Hands-free points on the map

For work where you walk and drop points, open **More** on the map and choose
**Hands-free voice points**. If the collection has several point layers, pick
the one to add to. A bar on the map says voice points are on.

- Say **point**. A point is dropped at your GPS position and its form opens.
- Say the answers. They fill the form as above.
- Say **done** to save it, or say **point** again. That saves the open record and
  drops the next point, so a run looks like "point, cover forty, species
  coyote brush, point, cover thirty ...".
- Words you say right after "point" in the same breath go to the new record:
  "point cover forty" drops a point and fills Cover.

While you talk, the bar and the form show one status (**Listening** or
**Hearing you**) and the words as the phone hears them, under "You said". A phrase
that is not a command shows for a moment as "You said, not a command", with a
reminder to say "point" again, and then goes. The form opens tall during a
session, the question you just answered is highlighted and scrolled into view, and
the next unanswered question is outlined with a dashed line. After a save the bar
says "Saved. Point 4", counting every point saved in this session, by voice or
by the button.
Nothing you say that is not a command is stored or logged.

A weak GPS fix is kept and flagged, as it is everywhere else in the app, and
the phone says so. If there is no fix yet it says "no GPS fix yet, say it again".
Tap **Stop** on the bar to end the session.

While a session is on, the screen stays on, and a notification says the app is
listening. If you switch the screen off or move to another app, it keeps
listening, but points are only dropped while the app is on screen. If you say
"point" then, the phone tells you to open the app. Answers to a form that is
already open still land, and each one is read aloud since you cannot see it. Saying
"point" over that form saves the record, but the next point waits until you have
opened the app and say it again.

## Tips and limits

- **Wind.** Wind noise is the biggest enemy. Hold the phone out of the wind, or
  use a headset or a wired microphone near your mouth. A misheard value is
  spoken back, but a word lost to wind is just missing.
- **Where your voice goes.** On Android 13 and later, with an on-device
  recognizer installed, your speech is recognized on the phone and does not
  leave it. On older Android, or without an on-device recognizer, the phone's
  speech service may send your audio to the service that provides it (usually
  Google). The iPhone app always recognizes on the phone.
- **Offline.** If your phone asks for the offline speech pack, install it in the
  Google app settings. Without a pack and without signal, voice says it needs one
  of them.
- **Say numbers plainly.** "Forty five", "two point five", "one hundred and five"
  and "one two" (for 12) work. "Forty percent" is fine. Other units ("forty feet")
  and run-together numbers ("forty forty") are refused, not guessed.
- **Same names twice.** If two questions share a name, voice leaves both alone and
  they stay on the screen.
- **Your phone's language.** If it is not English, voice is not offered.

If a value is wrong, tap it in the form and fix it as usual. Saying "undo" works
too.

## On an iPhone

Voice works the same on an iPhone, with the same words, the same commands and
the same sounds. A few things are different.

- **First use.** The first time you tap **Voice**, iOS asks for the microphone
  and for speech recognition. Allow both. If you said no, the button explains
  that voice needs the microphone, and you can change it in Settings.
- **Nothing leaves the phone.** The iPhone recognizes your speech on the phone
  itself, so it works with no signal and your voice is not sent anywhere. If your
  iPhone cannot do that for English, the **Voice** button and the hands-free
  menu entry do not appear.
- **Screen on.** While a hands-free session is on, the screen stays on, and
  iOS shows its orange microphone dot while the app listens. Points are only
  dropped while the app is on screen, and the phone tells you when it needs you
  to open the app.
- **Headsets.** A Bluetooth headset's microphone is used when it is connected,
  which helps a lot against wind.
