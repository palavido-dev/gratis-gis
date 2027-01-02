# Changelog

All notable changes to GratisGIS are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The
versioning policy is in [docs/VERSIONING.md](./docs/VERSIONING.md).

## [Unreleased]

## [2.8.0] - 2027-01-02

Minor release. Forms can now ask for a path, an area, an area around a point, a feature of another layer and a route, in the web form and on the Android and iPhone apps (the 2.7.0 note that these were not in the release no longer applies). Two people on one map now share one drawing even when two API instances run, and a save no longer overwrites what the other instance saved. Small uploads no longer use up a person's upload places. Read the Upgrading notes first.

Upgrading

- Run the usual upgrade (`./infra/upgrade.sh`). Back up first. 12 small database changes run on upgrade: new tables and columns for live map connection tickets, the road line of a route question, service accounts and sign-in methods. They only add; no existing data is moved or changed.
- After the first start, in the background: the server brings the engine stamp of every saved form up to date once. A form with a required path, area, area around a point, pick a feature or route question now asks an app older than 1.6.0 to update when the form opens; every other form opens as before, and such a question that is not required is simply left empty by an older app.
- If you run more than one portal-api instance (`GG_API_REPLICAS`, the compose default is 2), the bundled Caddyfile now sends the live sockets for one map to the same instance. If you keep your own Caddyfile, copy the `@realtimeSockets` block from `infra/Caddyfile`, or set `GG_API_REPLICAS=1` to run one instance, which is the safe setting behind your own proxy.
- Going back: the supported way is the safety copy that `./infra/upgrade.sh` takes (its rollback option), which puts the database back as it was and loses what was saved since. Installing 2.7.5 over the upgraded database without the safety copy has not been tried: the new tables and columns should simply be ignored, but a service account made on this release is unknown to 2.7.5, and forms stamped for the new question types keep that stamp until they are saved once.
- New setting, optional: `GG_INGEST_PROBE_TIMEOUT_MS`.
- Phone apps: Android 1.6.1 (GitHub release) and iPhone 1.6.3 (App Store) answer all the new question types. Apps older than 1.6.0 keep working with the forms they already supported.

Uploads and imports

- Fixed: uploads to the import routes (the import pages and the API) no longer use up a person's upload places. Since version 1.5.0 a small upload (a few kilobytes) never gave its place back, so after two of them a person was refused with "Too many imports are already running" (HTTP 429) until the API restarted. The place is now taken and handed back before anything else is waited for, including when the request ends early or the disk has no room.
- Changed: a file read that hangs while an import holds one of the person's import places (staging, probing, converting, completing an upload) is now given up after 15 minutes, and when the caller leaves. A running import is never cut short. The log says when an import place is taken or refused and by which kind of request, so an operator can tell what holds them. A read that is truly stuck inside the file library keeps its thread until the API restarts, but it no longer keeps the person's place. `GG_INGEST_PROBE_TIMEOUT_MS` changes the limit; the default suits every install.
- Fixed: the upgrade script now works out how much disk the new version needs (the unpacked images read from the registry, other images that change, the database image if it is rebuilt, and a margin) and stops before changing anything when it does not fit. It never wants less than 20 GB, and the deploy script runs the same check before it pulls. Its message names the free and the needed space for the safety copy and for the images, and says so when the sizes cannot be read. A pull that fails because the disk is full now says so and what to clear, in place of "usually a network hiccup", and is not retried. Nothing is deleted by the scripts themselves.

Shared drawing and live maps

- Fixed: shared drawing could lose edits when two API instances each held a room for the same drawing set, because a save wrote the whole feature list over the other's. A room now saves only what its people changed (features added, edited or removed), each with the copy it started from, and the store applies that under its lock: a feature another room changed meanwhile gets only the fields this room changed, and a removal of a feature changed meanwhile is refused (an edit beats a removal). Rooms also look at the store every few seconds and take in what the other room saved, saves of one room run one after the other, a final save that fails is retried a few times before the room is dropped (and logged), and more than 500 features in a set is refused and shown to the people in the room instead of cut. The markup panel's length and area toggle sends only the shapes it changes.
- Fixed: live map connections (who is on the map, shared drawing) were refused about half the time when two API instances run behind a load balancer, because the short-lived ticket for a connection was kept in the memory of the instance that issued it. The ticket is now kept in the database, works once even if two instances are asked at the same moment, lasts 30 seconds, and only a hash of it is stored. A new `realtime_ticket` table holds them; the upgrade adds it and nothing else changes. (#2472)
- Changed: the two live connection endpoints now limit a single message to 64 fragments, next to the existing size limit. The apps send each message whole, so nothing changes for them.
- Changed: the bundled Caddyfile (`infra/Caddyfile`) now sends the live sockets for one map (`/api/realtime/ws` and `/api/realtime/drawings-ws`) to the same API replica, so people on one map share one room. If you keep your own Caddyfile, copy the `@realtimeSockets` block, or set `GG_API_REPLICAS=1` to run one API replica.

Forms and the phone apps

- Added: importing a form from an XLSForm spreadsheet now carries its logic over: show-when, constraint, calculation, required and read-only rules, and `regex()` checks that pin the whole answer. Anything that cannot be carried is kept as text on the question and listed in a review panel in the form designer (go to the question, or mark it as handled), and the portal asks before such a form is shared. Choice filters are read but not applied yet: the list shows every choice.
- Changed: in the form designer, the popup title, search result label, map label text and geocoder result label show each field as a chip, added from a searchable picker, instead of typing `{{field}}`.
- Fixed: on Android and iPhone, a collection in Live mode whose map could not be read no longer opens a blank grey map. The app says the map did not load and falls back to the default basemap, and the iPhone no longer tells the person to download a collection.
- Fixed: on a photo point (image hotspot) question, a tap on a point now does nothing and a drag on it moves it, on Android and on iPhone and iPad (a tap used to place a second point on top of it). A point can be grabbed from 22 points around its centre, and a touch away from a point still scrolls the form.
- Changed: the iPhone hands-free voice screen now matches Android: the words heard show as they are said, the question a spoken value just went into is marked, and the next question voice can fill is marked.
- Fixed: on Android, a saved draft could open empty and lose its answers. A draft is no longer written over or removed while its form is still opening, a form opened right after another closed on the same draft waits for it, and a new form never replaces an existing draft.
- Added: a form can ask for a path or an area drawn on a map in the web form. Tap the map to add points, drag a point to move it, add a point at the middle of the map or at your location, undo, or clear. Length and area show in your units. A path or area that crosses itself, has no area, or runs across the 180 degree line is refused with a message. Forms with a required path or area are held back from apps older than 1.6.0 ("update the app"). A phone with an older app that still holds an older copy of such a form can send it without the path or area; the portal refuses that record and keeps it for a person to fix, so nothing is lost.
- Added: paths and areas on the Android and iPhone field apps, in a new record and in an edit. Move the map so the cross is on a point and tap Add point, add where you stand, or walk the line and a point is added every few metres. A walk keeps going with the phone locked or another app open, follows the collection's required GPS accuracy (or your stricter setting) and says so on the screen when no point is being kept, and it is saved as you go, so a closed app offers Continue drawing. An area that crosses itself or encloses nothing is flagged as you draw. The Android and iPhone apps no longer list paths and areas as questions they cannot answer.
- Added: a form can ask for an area around a point in the web form. Tap the map or use your location to set the point, then set how far the area reaches with the slider or by typing it (in metres or feet, by your region); the circle shown is marked "about" because the portal draws the saved area when the record is saved. A form can fix the distance. A buffer that would cross the 180 degree line or reach a pole is refused with a message. A form can fix the distance and the portal refuses any other on a changed answer.
- Added: the Android and iPhone field apps can now answer an area-around-a-point question. Move the map so the cross is on the point and tap Set point, then choose how far the area reaches (metres or feet by your region, or the distance the form fixes). The portal draws the saved area when the record is sent. Forms with a required area-around-a-point question can now be filled in on phones (needs engine version 11).
- Fixed: sending a form on Android stops a running Walk it before the drawings are cleared, and the draft is always removed once the record is queued.
- Added: a form can ask the person to pick a feature of another layer in the web form. The layer is drawn on a map (tap a feature to pick it) and can be searched by name or value. Only a reference to the chosen feature is saved; its name is looked up with each reader's own access, so a feature they cannot see, or one that was deleted, reads as not available. The form designer has a Source layer setting for the question.
- Added: the Android and iPhone field apps can answer a pick-a-feature question: choose a feature of another layer from the list (searched by name, kept on the phone with the form's collection) or on the map. The name shown follows one rule on the web and both phones. A pick left as it is on an edit is never refused. Needs engine version 12.
- Fixed: a pick-a-feature answer chosen from the portal still shows its name when the form is opened without signal, and the search looks at the same text on both phones.
- Fixed: after a restart, a background send waits for the start-up clean-up of leftover drafts, so a record that was already sent cannot be resumed from its old draft.
- Added: a route question on the web form. Place two to ten stops on the map, pick car, on foot or bike, and the saved record gets a road line with its distance and time. Saving never waits for the road: the portal draws it within about half a minute, and a straight line is shown until then. Needs engine version 13.
- Added: the Android and iPhone field apps can answer a route question: add two to ten stops on the map or where you stand, order them, pick car, on foot or bike. The phone shows a dotted straight line; the road line, distance and time appear after the record is sent and arrive with the next sync. Every question type now works on the web and both phones. Needs engine version 13.
- Added: in the attribute table, right-click a text column header and choose Convert to pick list. The portal shows the different values with their counts, offers to merge spellings that differ only in capital letters or spaces (it says how many records that changes, and does it only when you tick it, as normal edits so history, sync and restore to a time keep working), then sets the field's pick list. Blanks stay blank. The values are counted again right before the field changes, and if something new was saved meanwhile you see the updated list first. A list over 50 entries gets a warning and one over 200 is refused. A phone with an older form copy can still send a value that is not on the list: it is accepted and marked for review (never refused), and the owner fixes those under Review values outside the list in the column menu. Only the layer's owner, an admin or someone with the Manage share can do it.
- Fixed: on a small phone, or a phone held on its side, the question you were typing into could disappear when the keyboard opened, because the form's header and buttons used up the room that was left. While the keyboard is up, the strips that only inform (where the record is, the page bars, the voice row, Save draft) now fold away, and on a phone on its side the Back and Next row does too, so the question stays in view. Nothing changes with the keyboard down. A screen opened over the form (the scanner, the recorders, the camera, a map) now also takes the keyboard down, so it no longer sits over that screen's buttons.
- Fixed: on the Android app with a screen reader on, closing the scanner, the audio or video recorder, the photo camera, or a map opened from a form question now puts the screen reader back on that question, where it used to start again from the top of the form. The gallery and file pickers, sketch and signature, and turning the phone while one of these is open are not covered yet.
- Added: a data collection page has a Print voice card button. It makes a one page card for a clipboard (Letter or A4) with the questions of each point layer in order, the choices, what to say, and the voice commands, built from the same form the Android and iPhone apps open and following their voice rules (say the field name first, yes or no with the field name, questions voice cannot fill listed as on the screen, the note line only where a question is named Note). Portal only; the phones are unchanged.
- Fixed: on Android and iPhone, rows of a downloaded layer that left a person's reach (their area, own-rows-only or share changed) no longer stay on the phone after a change-only sync. The phone reads the layer whole once, resumes it if the signal drops, removes rows only when it is complete, and replays changes made meanwhile. A layer the portal says is no longer readable or is gone has its rows removed; a proxy's error page or an outage keeps them. Records not yet sent are never removed.
- Fixed: on Android and iPhone, refreshing a downloaded collection no longer drops a layer because its item lookup answered a plain 404, when the portal (2.7.0 and later) sends its own codes. Only the portal's own answer (layer gone or not readable) removes a layer, and it now removes the layer from the collection's list, not only its rows, once no unsent work names it. A portal older than 2.7.0 behaves as before.

Sign-in and admin

- Added: service accounts. Admins can make accounts for scripts and integrations. A service account has no password and never signs in; an admin makes its keys, sees when each was last used, and can revoke any of them in one click. Every account names a person who answers for it, and the page flags one whose contact has left. Keys on a service account do not stop for lack of a sign-in.
- Sign-in method addresses are re-checked every hour. If a method's address starts answering a private network address, admins are told (at most once a day, and again when it is fixed). These notices have their own type in notification settings, so muting backup notices does not hide them.

Accessibility

- Fixed: Screen readers now announce when an icon-only copy action succeeds.

## [2.7.5] - 2026-12-31

Patch release. Updates the ws WebSocket library to 8.23.4, which fixes a memory exhaustion problem (GHSA-rx28-c24h-x234). Upgrading is recommended. Nothing else in 2.7.4 changes.

Upgrading: there are no database changes and no settings to change, so the upgrade is quick.

- Security: ws is now 8.23.4 everywhere the portal uses it, and a root override keeps it from resolving to an older version. This closes GHSA-rx28-c24h-x234. (#2467, #2468)

## [2.7.4] - 2026-12-30

Patch release. Fixes the redirect address on Admin > Sign-in, which since 2.7.0 was shown without its host (for example "/broker/microsoft/endpoint"), so a new Microsoft or Google sign-in method could not be set up by copying it. The rest of the release is small fixes to the same page.

Upgrading: there are no database changes, so the upgrade is quick. Anyone who already typed the right address by hand, in the Microsoft or Google setup, has nothing to change.

- Fixed: Admin > Sign-in now shows the full redirect address to copy into Microsoft or Google, with its host. Since 2.7.0 the page showed only the path, so the address could not be copied as it stood. The page says so when the address cannot be worked out, instead of showing half of one, and notes that Microsoft does not accept an http address except for localhost. (#2447)
- Changed: the roles step of a Microsoft Entra method shows the name of a group that was entered by its ID (only when the group lookup is set up), a group picked by name or a new row starts with the role for people in no mapped group, the two links under the list no longer run together, "Last checked" shows hours and days, and a saved secret end date offers "Change the end date". The group name lookups run together and share about ten seconds, so a slow answer cannot hold the page. (#2447)

## [2.7.3] - 2026-12-30

This release makes Microsoft Entra sign-in easier to set up and look after. Admins get a warning before a client secret ends, can pick Entra groups by name, and people disabled at Microsoft are cut off from the portal when the provider check is on. It also fixes sign-in for people without an email address, imports of files with heights, sharing of data collections, and maps from an early QGIS plugin.

Upgrading: the upgrade rebuilds two map indexes (the shapes table's spatial indexes), which holds that table for a short time. A test measured about 4 seconds for 2 million shapes, but large installs should allow a few minutes with the portal busy. The upgrade applies four migrations in all. Two add nullable columns on the provider token table, and one adds a small table for the secret end dates. Those three are quick.

If the check of the account at the sign-in provider (off by default) was already turned on, admins may get one more "provider check is not working" email in the first two hours after upgrading. It comes from results stored by the older version. If the email comes again after that, the setup needs a look. A "provider check not working" email may also come from an old sign-in made before the upgrade.

Existing Microsoft and Google sign-in methods get the official button when the upgrade runs its sign-in step.

- Fixed: a person whose identity provider sends no email address (for example a Microsoft Entra account with a sign-in name and no mailbox) no longer stops on an "Update Account Information" page asking for one at their first sign-in. They go straight in with no address on their account, and get no emails from the portal until an administrator adds one. Invitations and accounts made in Admin > Users still need an email address, and a person whose provider does send an address sees no change. Upgrading makes the email, first name and last name optional in the sign-in realm (the deploy step and the NAS start both do it), so a one-word display name no longer asks for a last name either. The Profile page no longer shows the stand-in address, the admin emails about custom domains skip it, and the stand-in address cannot be typed as a real one. (#2394, #2400)
- Fixed: importing a file whose shapes carry heights (Z) or measures (M) no longer fails. This includes a KML saved from Google Earth, a PointZ or PolylineZ shapefile, a 3D GeoJSON or GeoPackage and a file geodatabase with heights. Since 2.2.0 such a file failed the whole import with a database error. The shapes are now imported flat. A point's height and measure are kept as number fields (`z_height`, `measure_m`) when the file has real values. Layers that already held such rows in their history rebuild their current state instead of stopping. (#2402)
- Fixed: the check of the account at the sign-in provider (off by default, first shipped in 2.7.0). The cut-off of a person who is disabled at Microsoft did not work in 2.7.0, 2.7.1 and 2.7.2, because the portal sent Microsoft an empty request, and the hourly admin email it sent then wrongly blamed the client secret. It works from 2.7.3, tested against a real Microsoft Entra directory. If you turned this check on, upgrade, then open the check's card in Admin, Sign-in and confirm that it reports a good answer. Installs that left it off are not affected. The card shows the provider's last answer and turns red when the check is on and has never had a good answer, and the email names the real reason. A "sign in again" answer is held instead of ending sessions in a loop, and a newer Microsoft sign-in replaces the stored token. (#2404, #2411)
- Fixed: sharing a data collection now checks that the person or group can read its map and basemap, and offers to grant view access, as sharing an editor already did. A collection that is already shared shows the same warning on its sharing panel. (#2407)
- Fixed: a map published by an early QGIS plugin, which kept its center and zoom in a view block, now opens at its saved view instead of the world default. No change for any other map. (#2399)
- Changed: the sign-in page has a finished look for provider buttons: a divider between the password form and the providers, the official Microsoft and Google buttons ("Sign in with ..."), two methods of the same kind told apart by name, and matching "link your account" and "check your email" pages, in all five languages. (#2409)
- Changed: Admin > Sign-in explains the places that were easy to get wrong. Adding Microsoft Entra checks with Microsoft before anything is saved: the directory (tenant) ID and application (client) ID are told apart (the same value in both boxes, or the two swapped, get a plain message), a client secret ID pasted in place of the secret value is refused, and a client ID or secret that the tenant does not accept is reported then and not at the first sign-in. The Roles step says so when no groups have arrived from the provider yet (everyone then gets the default role), and notes which Entra groups claim to choose. "Require it" says before you press it that you may be asked to sign out and sign in with the provider first. (#2410)
- Changed: the hono and tar packages are updated to patched versions. (#2413)
- Added: Admin > Sign-in warns before a Microsoft client secret ends. Enter the secret's end date (the portal cannot read it from Microsoft) when adding the method, replacing the secret, or later on the method's page. From 30 days before, the method shows a badge in the list, red once it has ended, and its page shows the date and the days left. Every admin is emailed 30 days before, 7 days before, and once when it has ended, once per end date. Replacing a secret without a new date removes the old date. A method with no date behaves as before. A new table and migration add this. (#2420)
- Fixed: a sign-in through an identity provider no longer attaches itself to an administrator account that has never signed in. Such an account is only used by signing in to it. (#2428)
- Added: for a Microsoft Entra sign-in method, the roles step can look up the directory's security groups by name ("Look up groups from Microsoft") with a search box and paging, instead of pasting group IDs. Pasting still works. It needs the Microsoft Graph application permission Group.ReadBasic.All with admin consent and the method's client secret saved under "Keep checking with the provider". The lookup runs on the server; the browser never receives the secret or a token. When the permission or the secret is missing, the page says so. (#2422)

## [2.7.2] - 2026-12-29

Patch release. Fixes the web page of a data collection, which did not open in 2.7.0 and 2.7.1, and the answers shown in response emails. Nothing else in 2.7.1 changes.

- Fixed: the web page of a data collection opens again. In 2.7.0 and 2.7.1 it failed with an error. A check in CI now keeps a page from calling code that only runs in the browser.
- Fixed: the "New submission" response email shows location and other object answers, and grid answers, as readable text instead of raw data.

## [2.7.1] - 2026-12-29

Patch release. Fixes for forms, map books and prints, rebuilding an Azure install, and a few access checks. Nothing else in 2.7.0 changes.

- Fixed: tightened a few access checks. Updating is recommended.
- Fixed: a new form starts with its item's title instead of "Untitled form", and a form saved with only the placeholder (in any of the five languages) is read with its item's title by the web field app, the public form page and the phones, without anyone saving it again (a phone that already holds the form keeps the old title until it downloads the form again). Admin > Organization settings no longer shows a page error caused by the browser's time zone list being read while the page was drawn.
- Fixed: a map book and a single print now say which layers they leave off because the map only shows them within a zoom range. The map book names them while you pick the scale and in the finished book's notes; the print names them under the preview, apart from layers that failed to load.
- Fixed: rebuilding an Azure install after losing the VM now works as documented. The database restore reaches the backup storage with the metadata guard on, and the guard only lets it through while the restore runs. The restore creates the stack's pinned networks first, so starting the stack afterwards no longer fails with an address overlap, and takes `--confirm-phrase` for scripts. `gg-azure.sh deploy` finds and removes the role assignments a lost VM left behind, and stops with `az`'s own message if it cannot list them. The restore steps build only the database image and pull the rest.
- Fixed: `pitr-missing-objects.sh` could report no referenced files for a database that had some, because it did not know the per-organisation key layout. It now uses the portal's key pattern, also reads the portal's own list of stored objects (`storage_object`), reads the same tables as the housekeeping scan, and warns when it finds none while the bucket is not empty.
- Fixed: deploying the Azure template again in a later month no longer fails on the budget's start date.
- Changed: `gg-azure.sh deploy` reports success only when Azure returned the deployment's results.
- Changed: the check that DuckDB spatial loads under the page policy now also runs in Firefox, and in WebKit (reported only). The docs list the 19 checks GitHub requires on main.

## [2.7.0] - 2026-12-28

Minor release. With the next Android and iPhone app releases, phones can answer sketch, image hotspot, ranking, picture, video, grid, consent, name and address questions. A new Admin sign-in with an option to require your identity provider, a database outside the Compose stack, Azure reference templates, backups to Azure, security tool logs, and tighter access checks for data collections and phone data. Read the Breaking and Upgrading notes first.

Not in this release: the path, area, buffer, pick a feature and route question types. The form designer lists them, a web form shows a note that they cannot be collected yet and lets the form be sent without an answer, and the phone apps ask for the web. They arrive in a later release.

Breaking and changed defaults

- Breaking (security fix): a data collection created from this release on lends its owner's edit right only on the map layers the map marks "Editable in field deployments", and only while the person who ticked each layer can still edit that layer. Collections made before this release keep the rule they had. In the map editor, turning that switch off for a layer, or removing the layer, now asks first when a collection's crews can edit it. To see what crews can edit today, run `operator collections:layer-switch-report`.
- Breaking: new portal passwords need 12 to 128 characters and cannot be the user name or email. Existing passwords keep working until changed. Start-up adds the rules to a realm that has none and never replaces rules an operator set.
- Breaking: attachments labelled as pictures are checked when attached, form photos included. A file that does not start like a picture is kept and recorded as a plain file, not as a picture.
- Changed: one person's open large uploads (tile layers, point clouds) now add up to at most 100 GB by default. A refusal is a 429 with Retry-After. `GRATIS_MAX_OPEN_UPLOAD_GB` changes it, 0 or off removes it.
- Changed: request limits count each signed-in person on their own (`RATE_LIMIT_PER_PERSON=false` brings back counting by address). `deploy.sh` verifies the signed release manifest for every release tag and stops the upgrade if the check fails; it needs Docker and outbound access to github.com, tuf-repo-cdn.sigstore.dev and rekor.sigstore.dev, and `GG_VERIFY_RELEASE=0` skips it. Keycloak records its own sign-in and admin events for 90 days (`KEYCLOAK_EVENTS_RETENTION_DAYS`).
- Changed: the portal warns when it sends mail without encryption, and `SMTP_REQUIRE_ENCRYPTION=true` refuses to. New installs set it. Pages no longer allow `eval` in scripts, and the content policy sets `base-uri` to none. The live map connection checks which page opened it.
- Changed: the database container no longer logs the values of slow statements (`log_parameter_max_length=0`), because its log can leave the host.
- Changed: a PostGIS Live connection whose host cannot be looked up now asks the person to try again instead of failing for good. On a database the install script creates for an outside server, only the owner login and the administrator who ran it can connect; a login of your own (reporting, monitoring) needs `GRANT CONNECT ON DATABASE <database> TO <login>;`. A database that already existed is not changed. See docs/cloud/external-database.md.

Upgrading

- Run the usual upgrade (`./infra/upgrade.sh`). Back up first. 25 small database changes run on upgrade: columns and tables for sign-in (the organization's sign-in switches, each person's last sign-in method, groups seen at sign-in, stored provider tokens), for imports and attachments (copy point, hashes, a clean-up list, an upload size and expiry), for a record's repeat entries (`form_submission.mirrored_at`), for a notification type, and tables for a feature that is off. One changes existing rows: rows of offline area requests whose person no longer exists are deleted, and a key now removes them with the person.
- One of them takes longer on a large install. It builds an index over the form responses table (`form_submission_unmirrored_idx`), reading every existing row once. The portal starts a little later because of it: on a test server it took about one second for 2 million responses (a 2.2 GB table, data in memory); a cold disk takes longer, roughly the time to read the table once. It has no statement time limit, so an interrupted upgrade can be run again.
- After the first start, in the background: the server brings the engine stamp of every saved form up to date once (older forms now correctly ask an older phone app to update; nothing about the forms changes, and their last-edited time does not move), and the repair job checks the last seven days of form responses with repeating groups and writes entries that are missing. A form that cannot be updated is tried again daily.
- `./infra/deploy.sh` (and a NAS stack on restart) now adds the sign-in claims to the apps once, switches off Keycloak's account page, adds the password rules, turns on the sign-in page languages and the Keycloak event log, and recreates Caddy when it still serves an old Caddyfile. If you do not use these scripts, see docs/UPGRADING.md. `infra/doctor.sh` reports what is missing.
- If you keep your own Caddyfile, copy these changes from `infra/Caddyfile`: the `compress_app` block, the 5 second retry on the portal-api proxy blocks, the `servers` block and `import` lines for your own certificates, and the object store host, which now answers 404 for `crossdomain.xml`, sends HSTS once and no `Via` header. On TrueNAS or Dockge, paste the new `docker-compose.nas.yml` and update the image tag (`GG_IMAGE_TAG`) in the same step. The print container is now our own Chromium image, which drops every capability and has a read-only filesystem; `CHROMIUM_MEM_LIMIT` on the NAS defaults to 1.5 GiB.
- New settings, all optional: `GRATIS_MAX_OPEN_UPLOAD_GB`, `SMTP_REQUIRE_ENCRYPTION`, `PUBLIC_CORS_ORIGINS`, `TRUSTED_PROXY_HOPS` and `TRUSTED_PROXY_CIDRS`, `CADDY_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, `RATE_LIMIT_PER_PERSON`, `REQUEST_LOG` and `REQUEST_LOG_TILES`, `KEYCLOAK_LOG_CONSOLE_OUTPUT`, `KEYCLOAK_EVENTS_RETENTION_DAYS`, `TILE_CACHE_SLOT_WAIT_MS`, `PORTAL_FIELD_VOICE`, `PORTAL_FIELD_TRACK_LOGS`, `GRATIS_SIGN_IN_PROVIDER_ONLY`, `GRATIS_BREAK_GLASS_USER`, `GRATIS_BREAK_GLASS_IPS`, `GRATIS_PROVIDER_CHECK`, `GRATIS_PROVIDER_CHECK_LIMIT_HOURS` (the per-person limit of the provider check, 72 hours by default, or off), `GG_VERIFY_RELEASE`, and for an outside database `POSTGRES_HOST`, `POSTGRES_PORT`, `POSTGRES_URL_PARAMS`, `POSTGRES_CA_FILE`, `POSTGRES_MIGRATE_URL_PARAMS`, `ADMIN_DATABASE_URL` (the administrator login used once to set the database up), `GG_EXTERNAL_DB_EMPTY_OK`, `GG_EXTERNAL_DB_BACKUP_OK` and `GG_ROLLBACK_DATABASE`. The portal warns at start-up when `JWT_ALLOWED_AZP` leaves out the ArcGIS Pro add-in while it is enabled.
- Keycloak is updated from 26.8.2 to 26.8.4, which fixes security problems in brokered sign-in, required actions, token revocation and redirect checks. It migrates its own database the first time it starts on the new image, as part of the usual upgrade. Keycloak does not support going back to an older version afterwards: to roll back, restore the safety copy the upgrade script takes (docs/UPGRADING.md, Rollback). A provider that sends `email_verified=false` in its ID token now gives an unverified email. Such a person cannot accept an organization invitation, or take over a row made for them ahead of time, until the provider marks the address verified.
- Phone apps: older apps keep working with the forms they already supported. A form that uses a rule an older app does not know now asks that app to update when the form opens (before, the record was refused later), and after the first start this includes some older forms. New data collections may refuse records from older apps for layers the map does not mark editable. Update the apps before field work that uses new forms or new collections. The newer question types, the portal address prompt and the collection page changes need the next Android and iPhone releases. A portal that requires its identity provider opens at the provider in the newest apps; an older app shows its password form, which the portal refuses.
- QGIS plugin and ArcGIS Pro add-in: no change is known to be needed, but neither has been tested against this release. The FeatureServer now answers more of what Pro's attribute table asks for (see ArcGIS below). Keep the add-in's client id in `JWT_ALLOWED_AZP` if you enabled the add-in.

Sign-in and identity providers

- Added: an admin can require everyone to sign in through the organization's identity provider (Admin, Sign-in, "Require your identity provider"), for installs that serve one organization. A portal password then stops working for everyone except one named emergency admin, so the provider's two-step sign-in and access rules cannot be skipped. It applies to the web portal, the Android and iOS apps, the QGIS plugin and the ArcGIS Pro add-in, and works with any sign-in method, not only Microsoft Entra ID. The ArcGIS token endpoint stops taking passwords too (a personal API key still works). The switch refuses to turn on unless the admin turning it on has just signed in through the provider, and turning it off puts back only the account roles it took away. `infra/doctor.sh` warns when the operator forces it (`GRATIS_SIGN_IN_PROVIDER_ONLY`) but the default role still allows account management. Details in the sign-in providers guide.
- Added: Admin > Security has "Phone and plugin sign-ins", where an admin sets how many days a field app, QGIS or ArcGIS Pro sign-in may go unused (default 30) and an optional total limit (off by default). The auth guide now says what keeps working when an outside sign-in provider disables someone, and how to cut them off at once (turn the member off in Admin > Users).
- Fixed: signing in through a provider whose groups are mapped to roles no longer takes admin from an admin who was made admin by hand when no group is mapped to Admin. Once a group is mapped to Admin, saving the mapping lists the admins who are not confirmed through it (including people whose groups are not known yet) and asks you to confirm, and groups never lower the last working admin, even when two admins sign in at the same moment. Saving or turning off the mapping also lists who would gain admin and refuses to leave the organization without an admin who can run it. Admin > Users shows the role each person has in the portal.
- Changed: when a provider leaves a person's groups out because there are too many to list (Microsoft Entra does this above about 200), their role is no longer reset to the default. They keep the role they have, someone new gets the default role, and the audit log records it. A person who is simply in no group still gets the default role. Upgrading adds one more user attribute and token claim, and one more mapper on each sign-in method that has a group mapping; run the upgrade as usual, nothing needs to be saved again. A person with too many groups to list who is removed from an admin group at the provider keeps admin until an administrator lowers them in Admin > Users, and the group mapping preview shows them as groups unknown, role kept.
- Fixed: two administrators who each lowered, turned off or removed the other admin at the same moment could leave the organization with no admin. Admin > Users now takes the same lock as the sign-in check and refuses the second one.
- Changed: requiring the identity provider now needs an emergency admin (the account that can sign in with a password if the provider is down). The server refuses to turn it on without one, unless the server operator named one with `GRATIS_BREAK_GLASS_USER`.
- Changed: while the identity provider is required, the emergency admin cannot be lowered, turned off or deleted in Admin > Users (the message says to pick another emergency admin first or turn off the requirement), and another admin cannot send it a password reset. That person can still change their own password. An emergency admin named by the server operator with `GRATIS_BREAK_GLASS_USER` is checked like one picked in the app when the requirement is turned on, and the Sign-in page warns if it no longer has a password.
- Changed: Admin > Users, the group sync and the group-mapping check now use one rule for "another admin who can get in": with the provider required, only admins the portal saw sign in through it count, and the emergency admin does not. An account linked to the provider in Keycloak but never signed in is named in the confirmation ("linked, but has not signed in through the provider yet") and does not count. A mapping that would leave only the emergency admin asks for a confirmation that says so, and is refused when there is no emergency admin.
- Changed: the operator command that turns a login off everywhere refuses with `would_strand_admin` when it would turn off the last admin who can get in, or the emergency admin, of an organization, unless the request sends `"force": true`. A forced run is marked on each organization's audit entry (`force`, and whether that organization was left without a working admin). When Keycloak turns such an account off, the sync still mirrors it and logs a warning.
- Changed: while the provider is required, lowering or removing an admin who could not get in anyway (never signed in through the provider) is allowed even when no other admin has signed in through it, so the emergency admin can clean up during an outage. The last admin who can get in is still protected.
- Changed: when the requirement is forced by `GRATIS_SIGN_IN_PROVIDER_ONLY`, the server logs a warning at start-up, `doctor.sh` warns, and Admin > Sign-in shows a notice if `GRATIS_BREAK_GLASS_USER` is empty or does not name an active admin. Usernames of the emergency admin are compared without regard to case.
- Fixed: when a sign-in comes back from the provider and the portal cannot complete it (for example the sign-in cookie is gone because the first password change took a while or a second tab started over), the sign-in page now starts again by itself once, which finishes without asking for anything because the provider still has the session. If it fails again within a minute it shows the message instead of looping.
- Fixed: saving a group to role mapping and turning on "Require your identity provider" no longer fail with a bare 403 on Keycloak 26. The install and upgrade step (`deploy.sh`, and a NAS on restart) now adds the sign-in claims to the apps once and switches off Keycloak's own account page, and the Admin page names `./infra/deploy.sh` if that step has not run. `infra/doctor.sh` reports which part is missing.
- Upgrading: Keycloak's own account page is no longer available to users (the `manage-account` role comes off the realm's default role). Anyone who signs in with a portal password now changes their password and sets up an authenticator app from Profile ("Change password", "Set up an authenticator app"). "Forgot password" still works where the install can send mail. The account page's list of your own sessions is not replaced. Nothing to do by hand; see docs/UPGRADING.md.
- Added: Admin > Sign-in is rebuilt as four steps in the order an admin works, with view, edit and remove for a saved method, a check box that names who would lose access, and a tested state that only counts a real sign-in after the last change. Your own web address and the sites your apps may embed moved to a new Admin > Addresses page, and every admin gets an Organization settings page. Admin search finds individual settings.
- Added, off by default: an admin can switch on, per sign-in method, a check of the person's account at the provider. It is built for Microsoft Entra ID. When it is on, a credential that belongs to a person (their sign-in, API keys and other tokens) stops working once the provider says the account is disabled or signed out, the emergency admin keeps working without the provider, and a person who has not been confirmed for a set time (72 hours by default) is signed out. `GRATIS_PROVIDER_CHECK=off` forces it off. Test it against your provider before relying on it. It is set up on a saved method's page.
- Improved: Keycloak sign-in pages appear in the person's language, and a refused provider sign-in lands on a page that says why and what to do.

Data collections

- Fixed, web field app: a download or sync of a collection's own layers reads a layer again in full when what you may see of it has changed (an area narrowed, own records only), and a layer you may no longer read is removed at the next sync. Records not yet sent stay in the Outbox.
- Changed: in the map editor, turning off "Editable in field deployments" for a layer, or removing the layer, asks first when data collections use the map and their crews can edit that layer now. The question names the collections. A layer drawn twice on a map shows what its other entry says, and a switch with no stored value shows as off.
- Changed: a data collection that follows its map's layer marks lends nothing while its map is deleted or its owner can no longer open it, and the collection page says so.
- Added: the data collection page is laid out in the order people use it and shows what crews can do on each layer. An owner is told about settings a co-manager saved and about map layers that are waiting for the owner. The Share tab opens from the item header, the layer list shows live sublayer counts, and a withheld share list says why. A collection can be started from a form.
- Added: an operator report of collections to check (`operator collections:grant-report`) and of which layers crews can edit against what the map marks editable (`operator collections:layer-switch-report`).
- Fixed: a layer's form is bound to the layer, not to its layer key.

Forms

- Added: the form designer sets an area buffer question's starting distance, its longest distance and whether the distance is fixed, in metres. These questions cannot be answered in any app yet.
- Fixed: on the web form page, a response the server refused is no longer sent again (with its photos) every time the page opens or the connection comes back; it waits for you to correct it or press Try again. The background sync no longer treats a 409 answer as accepted. A response an older page stored as failed because a photo upload got a temporary server error (for example "Upload failed: HTTP 502") is sent again instead of being shown as refused.
- Fixed: a form response sent by the browser's background sync now follows the same rules as the form page. Only a real refusal marks it as not sent; a dropped connection, a busy or failing server or an expired sign-in keeps it waiting and it is sent again with the same id. The sent time is recorded, only a whole-number offset within 14 hours is sent, and a photo that storage refuses for good (too large, a type it will not take) puts the response in the outbox with the reason instead of retrying for ever.
- Fixed: on the web form page, a response the server refused (for example a choice that was removed from the form) can be opened from the outbox with Edit and resend, corrected and sent, instead of staying stuck. The move and remove buttons of a ranking question now name the choice they act on, and a screen reader hears the new position after a move.
- Fixed: the web form page no longer says "Submitted" when a response is only saved on the device or the server refused it; it says which, with the reason. A response the server has accepted gives up the photo copies kept on the device, and finished rows are dropped after a week. The outbox, its statuses and its Try again button are translated and announced to screen readers, and the Receipts panel shows a load error with a Try again button instead of also saying there are no submissions.
- Fixed: a form response queued on the device now sends the time zone it was captured in when the browser's background sync delivers it, not only when the page does (only a whole number of minutes within 14 hours is sent).
- Fixed: when a form with a repeating group was submitted while the related table could not be written, the submission's repeat entries could stay missing from the related table for good, because the repair job only looked for a missing main row. A submission is now marked complete only when its main row and every entry row are in the layer, and the repair job writes the entries still missing, including for submissions from the last seven days that were already affected. One small database change runs on upgrade.
- Fixed: the PDF receipt for a form response now draws Latin, Greek and Cyrillic text, the minus sign and common symbols correctly, using the bundled DejaVu Sans font (about 1.4 MB added to the image; its licence is in apps/portal-api/content/fonts). Before, any character outside Latin-1, such as a minus sign, was printed as a question mark. An emoji the font has no glyph for is printed as [emoji], with one line on the receipt saying so, so a comment with a smiley still gives a receipt. Text the font cannot draw faithfully (Chinese, Japanese, Korean, Arabic, Hebrew, Thai and other scripts) is no longer replaced: the download is refused with a message naming the characters, and the answers remain intact on the Responses page.
- Fixed: a new question in the form designer no longer takes the id of a question that was removed from the form earlier, and the server refuses a save that gives a removed question's id to a different kind of question, because answers saved under that id would be read as the new question's. Putting the same kind of question back under its old id, or undoing a removal, still works. Forms saved before this change have no record of removed ids, so nothing is avoided or refused on them until a question is next removed.
- Fixed: when a form's author removes a question, an answer to it that was already captured on a device is no longer dropped when the response is sent. It is kept with the response, shown to the form owner under Receipts, and deleted with the response. Answers to questions removed before this release are kept only as text, so a photo among them is kept in storage but not shown on the layer record. Photos kept this way are not added to the layer's attachments; the form owner and organization admins open them from the Receipts list, and they are cleared by the orphan purge once the form is deleted.
- Fixed: an optional grid of several choices with a per-row minimum can be left blank, an export no longer drops matrix rows the form no longer has, and audio and file questions are held to their author's count.
- Improved: consent, name, address and grid answers are carried into every export format, and the consent wording is kept.
- Improved: the question types page covers sliders, ratings, likert and NPS scales, name, address and consent questions, grids and ranking, and which question types work on the web and on the phones. A new check fails the build when a question type cannot be answered on a surface it is offered on.

Field apps, Android and iPhone

Most of what follows arrives with the next Android and iPhone app releases. Android 1.5.1 and iPhone 1.5.1 do not have it, except that iPhone 1.5.1 answers sliders, ratings, likert, name, address and consent questions.

- Added, Android and iOS: sliders, star, heart and thumb ratings, likert rows and 0 to 10 scales, ranking, picture and image choice, image hotspot, sketch, video, consent, name and address questions, and grids (a choice, a rating, several choices or a dropdown per row) can be answered on the phone. A slider shows "Slide to answer" until it is touched. Files can be answered inside repeating groups, and edited. Path, area, buffer, pick a feature and route questions cannot be answered yet: the phone says so when the form opens.
- Fixed, Android and iOS: the tap buttons follow the same Add answer as the other Add controls, and each layer's form is read for that layer.
- Added, Android and iOS: the entry screen shows an aerial photo and a one tap Continue, and the collection page is redesigned as status tiles. An edit left unfinished on a record is kept with its files, a photo being saved survives leaving the camera, and saved pick lists are kept apart for each portal and person.
- The Android and iOS apps read the portal address from device management (Intune and other managed app configuration, managed Google Play). With a lock on, the sign-in screen shows the address instead of a box, and a link or code for another portal is refused. See docs/mobile-device-management.md.
- Managed phones can clear a removed account's data. Two optional settings, both off by default and only for phones whose organization set the portal address: when the portal confirms twice that the account was disabled or deleted, the phone clears that account's downloaded data and holds anything not yet sent, and can clear that too after the person saves it to a file or after 14 days. An expired sign-in, being offline or a server error never clears anything. The portal now answers a disabled or deleted account with a machine readable code.
- Added: an install can turn off voice capture, or limit it to the phone's own speech recognition, and turn off track logs, for every phone that signs in (`PORTAL_FIELD_VOICE` and `PORTAL_FIELD_TRACK_LOGS`; both default to on, as before). A mistyped value stops the portal at startup with a message. The apps keep the setting on the phone, so it holds offline, and pick up a change when they next go online. A device management console can make it stricter on managed phones (`voice` and `track_logs`), never looser. Turning track logs off stops new logging and keeps tracks that were not yet sent. Each app says what is off on its Account screen. See docs/field-app-switches.md, which also explains what happens to the voice on Android and iPhone.
- Fixed, Android and iOS: a mistyped or unknown portal address now gets a plain sentence ("That doesn't look like a portal address", "We couldn't find that portal", "We couldn't reach the portal") instead of the system's own error text.
- Fixed, Android and iOS: the Collections list and the utility network list are read to the end, a page at a time. Before, a person who could open more than 200 collections silently lost the rest. The portal now sorts the list by when each item changed and then by id, so a page edge never repeats or skips a row. Saved utility networks are tidied up only after a list that is known to be whole; a load that fails or stops short removes nothing downloaded.
- Added, Android and iOS: saved utility networks are listed on the Account screen with their size and a Remove, and removing a collection from the device also offers to remove its saved network, taken along by default and still taken when unsent work follows with a second question, and says when the network stays because another downloaded collection uses it. Remove is off while a download runs. Networks no collection links to are no longer tidied up on their own.
- Changed: on the Android and iPhone apps the sign-out and switch-portal notice now also says how many unfinished drafts stay on the phone, not only the unsent edits, so nobody handing the phone on thinks everything was sent.
- Fixed: the web field app's collection list read only the first 500 collections the portal sent by default. It now reads them all.
- Added, Android and iOS: a form with a required question the phone cannot answer now says so as soon as it opens, naming the question, instead of failing at Submit. When a question the phone cannot answer is optional, the confirmation after Submit names it as left blank. Submit is still refused for a required one.
- Fixed, Android: the form for a collection without a map showed two Back controls, one above the other. It has one.
- Fixed: track logs now belong to the person who recorded them, are listed only to them and are removed with their other data when an organization clears a removed account. Someone else signing in ends a running recording, in the sign-in itself, and the track is saved under the person who made it. With nobody signed in the Track log switch says why it does nothing.
- Fixed: a record's details and the parent a new record is linked to are read from the phone's copy only when the signed-in person downloaded it, and a collection's permissions are kept per person, so what another person's account was allowed is never applied to the next one. A clear of a removed account also removes its saved utility network copies.
- Changed: when a portal starts answering at a new address, unsent work made at the old one is no longer hidden. After sign-in the app asks the new address about each collection and, only for those it knows and lets this account use as the work needs, asks the person once whether to send the work there. Nothing moves without a yes, and every record keeps its identity so a resend cannot make a duplicate. If the person leaves it, the Outbox keeps a quiet line with a way to send it later.
Field apps (Android and iPhone)

- Changed: signing out of a phone app now also ends that phone's session at the sign-in server, as a short background request that never delays signing out and is skipped with no connection.
- Added: a managed setting `allow_gallery_copy` (default true) that turns off copying photos to the phone's gallery and hides the switch for it, the same on both phones. See docs/mobile-device-management.md.
- Changed: a link or QR code for a portal this phone has not signed in to before now asks the person to confirm the address once, in plain words, before the sign-in page opens. Typed addresses, portals already used and managed phones are unchanged.
- Changed: a plain http address now gets the "needs a secure (https) address" message on Android, and on release builds of the iPhone app.
- Changed: the first sign-in after signing out asks for the password again, so the next person is not let into the last account by the browser's cookie. A portal that signs in through an outside provider such as Microsoft Entra passes the request on, so the provider asks again too; a provider entry that sets its own prompt value, or a provider that ignores the request, can still sign the person in without a password. If the earlier sign-out could not reach the sign-in server (no connection), the app keeps it and ends it before the next sign-in page opens. If that still does not work, the sign-in page opens in a private tab (Android, where the browser offers one, otherwise after the server's own sign-out page) or a private session (iPhone), so the browser's old sign-in cannot stop the next person. The sign-in server's field app client needs `gratisgis://auth-callback` as a post logout redirect address; `deploy.sh` sets it, and an install that manages the client by hand adds it.
- Note: when a phone signs out, Keycloak 26.0 ends all of that person's phone sessions, while 26.1 and later end only that phone's.
- Fixed: on iPhone, saved network copies, collection preview pictures and form pictures are now kept out of iCloud and computer backups with the rest of the app's files. Copies already on the phone are moved, not lost.

Items, ArcGIS and imports

- Improved: export to ArcGIS Online carries pick lists, ranges and shared pick lists as field pick lists, writes field descriptions the way Map Viewer keeps them, draws the web map, and checks the real publish privilege name. Its messages are in the portal's languages (#958).
- Fixed: the FeatureServer answers what ArcGIS Pro's attribute table asks for (rows, row count, ordered ids, domains and unsupported operations in Esri's error shape), the layer description carries `gratisLayerId`, and the layers list leaves out layers the caller may not see.
- Added: server support for moving an ArcGIS layer into GratisGIS with the Pro add-in: a layer is private while a move is open and a move on a shared layer is refused, copies carry hashes and a run id, an import can keep the source file's own ids, imports record where the copy stands, and files a clean-up removes are kept for 7 days with a list, a download and a restore. The add-in is off unless `ENABLE_ARCGIS_PRO_ADDIN=1`.
- Added: an item remembers the source of a data layer it was published from, and the items list can find the layers published from it.
- Improved: loose matching folds more accented letters, with the same result on the portal, the server and the phones, and chart bars published to another source select every spelling the bar counted.
- Improved: the Items start page, the first layer's zoom, table counts and row numbers, chart order and the print picker.

Self-hosted installs on Azure and on company networks

- Added: a database outside the Compose stack, for example Azure Database for PostgreSQL. `POSTGRES_HOST` and the settings in Upgrading point the portal, Keycloak, `deploy.sh`, `doctor.sh`, upgrade and restore maintenance at it, with a guarded migration copy and a tested restore list. Existing installs on the bundled database change nothing. See docs/cloud/external-database.md for what has been tested on a real server.
- Azure: a reference template (Bicep) and guide for running a self-hosted install on one Azure VM, with a data disk, Key Vault for the install's secrets, a Blob container for database backups, logging, VM backup, and Bastion for admin access. It has been deployed and run on a real subscription, on earlier code than this release; docs/testing/azure-tests.md says what ran and what did not. See docs/cloud/azure.md.
- Added: an Azure Database for PostgreSQL option in the Azure template, with Key Vault settings and notes for restored servers.
- Added: running behind a web application firewall or load balancer. `TRUSTED_PROXY_CIDRS` (Caddy) and `TRUSTED_PROXY_HOPS` (portal-api) say how many proxies sit in front, so limits and logs see the person's address and not the proxy's. Both are off by default and a forged `X-Forwarded-For` is still never believed. Addresses with a port, as some gateways write them, are handled. See `docs/operations/behind-a-waf.md`, which also lists what to allow through the firewall.
- Added: your own certificate instead of Let's Encrypt. Put the certificate and key in `infra/caddy-certs/` (or the folder named by `CADDY_CERT_DIR`) with a one-line `.tls` file per host, and set `NODE_EXTRA_CA_CERTS` if an internal authority signed it. If you maintain your own Caddyfile, copy the `servers` block and the `import` lines from `infra/Caddyfile`.
- Improved: the call a field app makes for what the person may do on a collection (`GET /items/:id/field-access`) now reads the collection, the layer and the owner's rights once per call instead of again for every sublayer and every add, edit and delete check. In a 150-phone test it was the slowest route because each call made dozens of queries. The answers are unchanged, and nothing is kept between calls.
- Improved: a map tile that finds every tile worker busy now waits up to 3 seconds for one before the server answers 503, so a few people opening uncached maps at the same moment no longer leave holes in the map. The limit on tiles worked out at once is unchanged, and `TILE_CACHE_SLOT_WAIT_MS` sets the wait (0 turns it off). The web map also asks again for a tile that got a 503.

Printing

- Fixed: the satellite basemap (USGS imagery, which ends at zoom level 16) no longer goes blank when a map or a printed page is zoomed in closer than the imagery goes, for example a map book at 1 inch = 100 ft or closer. The last level is now stretched instead, and a basemap with a known deepest level behaves the same way.
- Added: the portal now sends the deepest zoom of each raster basemap (`imageryMaxZoom` on the basemap item, from the owner's max zoom or what the provider is known to serve), and the web map uses it, so an owner's own max zoom now applies on the live map as it already did in prints. Older apps ignore the new field.
- Fixed: a print or map book of a map that was saved without layer styles (for example one made by a script) no longer fails with "Cannot read properties of undefined"; missing styles get the same defaults the map editor uses. Before this, a single print of such a map came out without that layer and the ones after it, with no notice. A print where a layer cannot be drawn now says so on the sheet instead of finishing late and incomplete, and a map book that fails logs where in the page it failed.
- Changed: printing, reports and map books now run in Chromium from Debian with a small program of our own in front of it (`infra/chromium`), in place of a third-party Chromium wrapper image whose licence (SSPL) many organizations cannot accept. The access token, the limit of three sessions at once per container and the six-hour session limit work as before, and `CHROMIUM_WS_ENDPOINTS` does not change. The container now drops every Linux capability and has a read-only filesystem. Upgrade: `./infra/deploy.sh` pulls the new `chromium` image like the other images. On TrueNAS or Dockge, paste the new `docker-compose.nas.yml` and update the image tag (`GG_IMAGE_TAG`) in the same step; until you do, the old container keeps working. The image is rebuilt with Debian's current Chromium in the first publish of each week. On TrueNAS and Dockge the default memory limit of the Chromium container goes from 1.25 to 1.5 GiB (`CHROMIUM_MEM_LIMIT` still overrides it), so long map books with heavy imagery have more room.
- Improved: a print says when it is incomplete and names the table export scope.

Backups

- Added: the opt-in continuous database backup can use an Azure Blob Storage container as its repository (`PGBACKREST_REPO1_TYPE=azure`, key types shared, sas or auto for a managed identity). Tested in CI against the Azurite emulator with a shared key, and managed identity was tested on a real Azure subscription (setup, check, a full backup, a restore to a time and the role limits; see docs/testing/azure-tests.md). SAS was not tested. S3 stays the default and existing `.env.pitr` files need no change. See docs/cloud/backup-design.md, "Azure Blob Storage".
- Added: an hourly copy of photos and files to a second place (an Azure Blob container with a retention policy, or any S3 store), with a restore script that lines up with a database restore to a time. Opt-in, off by default: `infra/files-backup.sh`, `infra/files-restore.sh`, docs/cloud/file-backup.md. The Azure template adds the container, the policy, a role that cannot delete, and backup alert rules meant to resolve on their own and send one email per episode. The copy with the VM's identity, its no-delete limits and a file restore were tested on Azure (docs/testing/azure-tests.md). A locked retention policy, the lifecycle rule over time and alert emails were not.
- Docs: the backup and restore pages now say what has been tested (a staging run against a real bucket and a second server) and what has not, and a stale line about report templates is fixed.

Logs and security checks

- Improved: web pages no longer allow `eval` in scripts (`unsafe-eval` is gone from the page policy; WebAssembly keeps `wasm-unsafe-eval`). The one component that needs it, the DuckDB engine behind the Analyze panel, runs in a worker that carries its own policy.
- Added: `PUBLIC_CORS_ORIGINS` narrows which other websites may read the open-data routes (`/api/public/*`, OGC API, STAC, CSW and the public catalog) from a browser. Empty or `*` keeps today's behaviour (any site, read only, no credentials). `off` sends no cross-origin headers on those routes, which suits an install reachable only inside a company network. A comma list of origins lets only those sites read them. A value that is none of these stops portal-api at startup with a message saying what is allowed. It is passed through the production and NAS compose files.
- Fixed: a sign-in link with a `callbackUrl` that is not a path or an http(s) address (for example `?callbackUrl=123`), or a stale return-address cookie of that kind, answered 500. It now signs in normally and lands on the home page. Return addresses on other sites were already refused by NextAuth and still are.
- Added: a request log for security tools. Set `REQUEST_LOG=1` and portal-api writes one JSON line per request to its container output: time, request id, user, organization, role, how the caller signed in, method, route pattern, status, duration, client address and user agent. It never holds the URL, the query, a body, a password, a token or an API key. Off by default. See `docs/operations/request-log.md`.
- Added: Keycloak now records sign-ins, failed sign-ins, password and two-step changes, lockouts and admin changes, keeps them for `KEYCLOAK_EVENTS_RETENTION_DAYS` (default 90) and writes them to its container output. New installs have this on; an existing install gets it on the next deploy or start. `KEYCLOAK_LOG_CONSOLE_OUTPUT=json` makes Keycloak's output JSON.
- Added: Admin > Audit has a download for a date range, as CSV or JSON lines, and `operator audit:export` does the same from the server. Each download is recorded in the audit.
- Added: every release now publishes a CycloneDX SBOM for each image, signed the same way as the images (as an attestation on the image and as a signed archive on the release). docs/verifying-releases.md shows how to download and check the SBOMs, the signed images and the release manifest.
- Improved: deploying a release tag with `infra/deploy.sh` now verifies the signed release manifest (cosign) and pulls every image except the database image by the digest in it. If the check fails it stops before pulling anything and leaves the checkout on the running commit. It needs Docker (it runs a pinned cosign image when the server has no cosign) and outbound access to github.com, tuf-repo-cdn.sigstore.dev and rekor.sigstore.dev. A commit that is not a release is pulled by its sha tag as before. `GG_VERIFY_RELEASE=0` skips the check for mirrored or offline installs. See docs/UPGRADING.md.
- Hardened: the Keycloak, storage, Caddy and script-runner containers no longer hold the raw-socket capability (NET_RAW), so they cannot forge another container's network address. Nothing in them used it.
- Added: a load test for sizing a server (`tools/loadtest/`). It uses k6 to run phones syncing points with photos and people viewing a map, with a seed and cleanup script and a server monitor that records CPU, memory, disk and database connections. See the README there. It changes nothing in the portal.
- Improved: the Azure template backs the VM up with the Enhanced policy, which Azure Backup needs for a Trusted Launch VM, with options for a backup every 4 hours, how many days fast-restore snapshots are kept, and (off by default) vault immutability. It also gains `diskControllerType` for sizes that only take NVMe disks, and the Azure guide now covers checking VM size and quota before a deploy, choosing the version on the first install, and tearing a test install down. See docs/cloud/azure.md.
- Added: optional Azure settings, all off by default: a choice of operating system image (for a hardened one), an Azure Container Registry the VM can pull from with its identity, platform patching, and a route table for the VM subnet. A new guide, docs/cloud/azure-hardening.md, covers them with notes on outbound traffic, Defender and scanning.
- Fixed: on the Azure template, Keycloak sign-in events and the request log now reach Log Analytics (the data collection rule took the wrong facility and level). A daily cap on log volume (`logDailyCapGb`, 2 GB by default) emails at 80 percent and when it is hit, and `logTransformKql` and `collectContainerLogs` limit what is stored. Starter queries in docs/operations/request-log.md now use the `Syslog` table.
- Fixed: the object store's host no longer serves a `crossdomain.xml` that allows any domain (it answers 404, in every Caddyfile), the sign-in host sends the HSTS header once instead of twice, and the proxy no longer adds a `Via: 1.1 Caddy` header.
- Fixed: `infra/deploy.sh` now recreates Caddy when it still serves an old Caddyfile after a restart. A restart does not pick up a replaced Caddyfile, so an upgrade could leave the proxy on its old configuration (and miss its security fixes) with only a warning.
- Improved: text contrast was checked in every theme and low values raised, and dashboards, charts and drawings were fixed for contrast found with real data. The landing page has a skip link and keyboard navigation.
- Fixed: screen-reader users find one main content landmark on the release history page.

Help pages

- Docs: the question types page, the phone forms page, the Azure guide with its hardening and external database guides, the backup and restore pages and the sign-in providers guide were updated, and public project docs were corrected.

## [2.6.3] - 2026-12-27

Patch release. A security and permissions fix for data collections. Upgrade recommended. Nothing else in 2.6.2 changes.

- Fixed: collection settings saved by a co-manager keep the owner's approved map layers. Layers added to a collection's map since the owner last saved stay closed to collectors until the owner saves the collection, and layers removed from the map are dropped from the approved list. A save that changes the collector access, the targets or the map choice is still credited to the person who made it. The check for a change of settings no longer counts the order of keys.

## [2.6.2] - 2026-12-24

Patch release. Fixes photos, signatures, audio and files that the portal refused for some forms. Nothing else in 2.6.1 changes.

- Fixed: on the phones and in the web field app, a photo, signature, audio or file question that is not tied to a column of the layer (the Invasive Species Sighting form's photos, for example) was refused when it was sent after its record, with "\"photos\" is not a question on this layer." The record arrived, and the photo stayed on the phone under "Photos the portal refused". The portal now accepts the file questions of the forms that write to the layer. Photos already stuck on a phone go through when you tap Retry once the portal is updated; nothing needs to be re-taken.

## [2.6.1] - 2026-12-24

Patch release. Fixes a gap in the host checks for PostGIS Live connections. It affects signed-in people who are allowed to publish items, on every install that has PostGIS Live turned on. Upgrade when you can; nothing else in 2.6.0 changes.

- Fixed (security): when a PostGIS Live connection was tested, created or opened, the portal checked the host name and then looked it up again to connect, so a name that answered differently the second time could reach an address the check refuses. The portal now connects only to an address that passed the check, and still checks the server certificate against the host name you typed. Saved connections are checked every time they open, not only when they are saved. Thanks to Ugur Celik (ucsurf), GitHub @ucsurf, for reporting this privately.
- Fixed (security): some other ways of writing a host name no longer get past the block on this stack's own service names. The portal also refuses the addresses those service names have on the Compose network, wherever the stack's containers run beside the API (the standard and NAS Compose files both do). On a host-network or no-Docker install, where the names would go to your own DNS, that address rule does not apply.
- Breaking (security fix): a saved PostGIS Live connection whose host now points at a loopback or link-local address, at one of this portal's own services, or at an address on your `POSTGIS_LIVE_DENY_HOSTS` list stops working, and says why ("This connection's host now points at an address the portal may not use ... Edit the connection and use the database's own address."). A saved host written as `localhost` or a stack service name keeps working as before.
- Changed: testing a connection and creating one are limited to 6 tests a minute and 30 an hour for each person. The message says how long to wait. Creating a connection counts as one test.
- Changed: a connection that is refused, times out, or is answered by something that is not a PostGIS database now gets one message: "Could not reach a PostGIS database at that host and port." The messages for a wrong role or password and for a missing database still appear, once a PostgreSQL server has answered.
- Changed: `POSTGIS_LIVE_ALLOW_HOSTS` now also exempts a saved connection, and a host listed there skips the rule against this stack's own addresses as well as the own-address rule. It still never overrides loopback, link-local or the deny list.
- What to do: if authors should not use the portal's own database server for PostGIS Live, list its host in `POSTGIS_LIVE_DENY_HOSTS` (a separate database server is not blocked by default). Never reuse the portal's own database roles for a PostGIS Live connection. Open any PostGIS Live connection that now reports a blocked host and give it the database's own address.

## [2.6.0] - 2026-12-22

Minor release. Utility network tracing (shut-off valves, flow, customers) in the portal and in the Android and iOS apps, hands-free voice capture in the apps, unsent records saved to a file, shared offline map files, a reworked field map in the web app, and two access-check tightenings.

- Breaking (security fix): a data collection lends its owner's edit right on a layer to the people it is shared with, and now only while the person who last set its layers and collector access can still edit that layer too. A collection set up by someone who has since left the organization, or can no longer edit the layer, stops letting collectors write until its owner saves its settings again. A layer added to the collection's map later is not open to collectors until the owner saves the collection's settings again. The collection page says when collecting is switched off and why, but cannot see every case, for example a setter who is still here but can no longer edit a layer is found only when a collector writes. Collections that changed hands before this release are credited to their earlier owner on the first start, and imported collections arrive with the layers their map drew. Open each collection that was reassigned, or whose map has changed, and save its settings. Collectors whose records were refused can send them again from the Outbox once the owner has saved.
- Breaking (security fix): a layer rule that reads another layer (a lookup, a calculated value or a check) now uses that layer only when the layer's owner, and the person who last changed the rules, can both read every row of it. Otherwise a calculated value is no longer filled in, and a check rule refuses new records (and edits to the fields it checks) with a message that says the rule could not be checked. This is most likely on a layer that was reassigned from someone who has since left. To fix it, give both people full read access to the source layer, or have the layer's owner change a rule and save it, which makes them its author. Saving without changing a rule keeps the old author.
- Upgrading: three small database changes run on upgrade (a Network item type, two columns on offline packages), and a fourth fills in which layers each map-based data collection may use, so collectors are not refused after the first start. Nothing else needs doing. The first start also records who set up each reassigned collection and rule, once, and writes the ids of the collections and layers it credited to an earlier owner to the portal-api log (look for "Recorded the earlier owner"). Check those first if collectors report refused records.
- Added: Network items for utility tracing. A Network names the pipe, valve and structure layers of a water, sewer or storm system. It finds what is connected, shows which valves to close to shut off a main (a valve that will not turn can be marked, and the trace goes around it), traces flow, counts customers and adds up a column, checks the connections and lets you add joins by hand, and exports a CSV. A water network can be exported to EPANET. A collection can be linked to a Network. See the new help pages "Network" and "Trace a network".
- Added, Android and iOS: trace a collection's network on the phone, with the map, the valves to close, customers and totals, and a tap on a valve to open its record. The network is saved on the phone for use offline. Tracing needs this release or newer on the portal.
- Added, Android and iOS: hands-free voice capture. Speak answers into the open form, or run a hands-free session on the map that places points by voice. See the voice capture help pages.
- Added, Android and iOS: when records or photos have been waiting more than an hour, the Outbox offers "Save unsent records to a file". It makes one zip per collection (records as plain JSON, photos as files) and opens the share sheet. In the portal's field view, More has "Add work from a saved copy", which queues the file's work for the normal send. A record the portal already has is skipped, so nothing is doubled. The file is not encrypted.
- Improved: a form's record is sent before its photos on iOS and in the web field app, so a photo that fails no longer holds the record back.
- Improved, Android and iOS: offline map files are shared between collections that use the same map, a recent imagery package is reused instead of rebuilt, preparing and downloading show real progress, and shared files are marked on area rows and on the Storage screen. Offline area buttons say what they do.
- Improved, web field app: the map has Layers and Basemaps tabs, a More menu as a bottom sheet, a Records in view button, search and group chips on the collection list, a compass in the thumb stack, and a Back button after Zoom in the records-in-view list.
- Improved: the What is here list names every row, colours the record symbol, and a row can Zoom, open Details or Navigate. The feature details sheet in the apps has a Zoom tile. Names in the tap list use the title and first answers.
- Improved: a refused edit that the portal gave no reason for now says what the number means (sign in again, no permission, too big, portal problem) in the web app, Android and iOS. Common portal errors show plain translated messages.
- Added: API keys can have any expiry from 1 to 730 days, not only the preset choices.
- Improved: charts group categories without regard to case or accents, so Carrefour and CARREFOUR are one bar, labelled with the most common spelling. Clicking the bar selects all of them.
- Improved, Android and iOS: the apps ask you to confirm a sign-in server that is new for a portal, which matters when a portal address comes from a link or QR code, and they send tokens only to the confirmed server. Plain http is for test servers on your own machine or network.
- Improved: the apps draw the portal's default basemap when a map names none, and maps saved with an empty basemap pick up the organization's default on update.
- Improved: offline areas offer only basemaps the person can read, and the warning in the reassign dialog says a data collection needs a save.
- Improved: the portal now compresses the phone network package, which shrinks to about an eighth. The Caddy file in `infra/` carries the change; if you maintain your own copy, add the `compress_app` block from `infra/Caddyfile`.
- Fixed: satellite areas for offline use now stop with a clear message where the imagery source has no detailed imagery for the area, instead of saving a nearly blank map. Imagery from sources that mix PNG and JPEG tiles is no longer dropped.
- Fixed: a collection's picture on the Collections list is now drawn when its map uses a vector-style basemap, using the organization's default raster basemap instead of leaving a placeholder.
- Fixed: the Network page opens on its pipes (also when the layer has no stored extent), and counts use singular and plural.
- Fixed: signing in with an account whose role the portal does not recognise (for example `editor` instead of `contributor`) showed only "Something went wrong". It now shows a page that says the role is unknown and which roles are valid, and the account still gets no access.
- Fixed: a valve that will not turn keeps its number on every screen, in the portal and in both apps.
- Security: updated mysql2 and semver to patched versions.
- Fixed: the signed-in OGC landing page now has the service-desc link and the OpenAPI document.
- Fixed: adding a feature through the API with a `globalId` that is not a UUID now answers 400 and names the row, instead of an unexplained 500. Nothing is written.
- Improved: Caddy keeps trying for up to 5 seconds when it briefly cannot find the portal-api service, instead of answering 503 at once. The change is in `infra/Caddyfile`; if you keep your own copy, add the same retry to its portal-api proxy blocks.
- Docs: a help page for uploading vector files, with screenshots, from a contributor.

## [2.5.0] - 2026-12-19

Minor release. Your layers in QGIS and ArcGIS Pro as OGC services, Tap mode, confirm-location, undo and send options in the field apps, links and QR codes that open a collection in the app, and the iPhone app on the App Store.

- Added, Android and iOS: Tap mode. A collection owner sets up a board of tap buttons, and one tap saves a point at the current GPS fix with the button's preset values and no form. A button can ask for a Save or Discard card first. Presets on GPS or server-stamped columns are refused. Undo is offered after a tap.
- Added: a collection setting to confirm the location after capture. The field apps show a Save or Discard card with the accuracy before the point is kept.
- Added, Android and iOS: Undo bar after saving a record, and a choice of how the outbox sends (right away after the Undo window, every 5 to 60 minutes, or only when you press Sync now).
- Added: a link and a QR code in the portal that open a collection in the field app, and a scan option on the app's sign-in screen. The apps remember portals you signed in to for one-tap switching.
- Added, Android and iOS: streaming capture spacing by distance, time or both, in metres or feet.
- Improved, Android and iOS: imagery tiles skipped in an offline download are shown, the app asks for notification permission before a download starts, and the Outbox names a queued row after its record.
- Improved: offline imagery downloads retry when the tile service answers 504, and show a size estimate for each basemap.
- Added, Android and iOS: offline areas can be named. The Download this area sheet has a Name field, and each of your areas has a Rename button. The name is kept on the portal, so it follows the area to every device. Nothing needs doing on upgrade.
- Fixed, Android: a file error while undoing a save no longer reports a failed undo.
- Fixed: a map no longer crashes when its style is replaced while loading.
- Released, iOS: GratisGIS Field 1.0 is in the App Store.

- Changed: the Chromium service that makes PDF prints, reports and map books moves to Chrome 160 (browserless 2.66.1). Update the compose file and the images together, which the normal upgrade does. A `CHROMIUM_WS_ENDPOINTS` you set yourself keeps working: the portal adds the one Chrome flag maps now need unless a URL carries its own `launch` parameter.
- Added: data layers can be opened in QGIS, ArcGIS Pro and other desktop GIS as WMTS, WFS and WMS services at `/api/ogc/...` (signed in with a personal API key) and `/api/public/ogc/...` (public items only), and a map can be opened as a WMS. QGIS can edit a layer through WFS-T with a key that is not read-only. Every service uses the portal's own sharing, area and own-records rules, and an edit is applied all or nothing. Nothing needs doing on upgrade. See the new help page "Use your layers in QGIS and ArcGIS Pro".
- Improved, iOS: on an iPad, forms and the outbox keep to a readable width in the middle of the screen instead of stretching across it.
- Added, iOS: an About screen with the license, a link to the source code and the open-source notices, and the privacy manifest the App Store asks for.
- Upgrading: Keycloak moves from 26.0 to 26.8.2 on every stack. Keycloak migrates its own database on the first start, so take a backup first and do not roll the image back afterwards without restoring it. The upgrade (`upgrade.sh`, `deploy.sh`) and the NAS start also give the portal's admin service account the new `kc-admin-api` scope that Keycloak 26.8.2 requires for its Admin API, so the Users page keeps working. If you run your own Keycloak clients against the Admin API, add that scope to them as a default scope. The first start migrates the Keycloak database and can take a few minutes, so wait for it to report healthy. `KEYCLOAK_FEATURES=admin-fine-grained-authz` is read as `admin-fine-grained-authz:v1` by the upgrade, because the plain name now means a newer permission model; use the `:v1` name if you start the stack some other way. A redirect URI of a client you added yourself that has a wildcard right after the host name now behaves differently. Keycloak also now keeps failed login attempts in its database. Nothing else needs doing.

- Fixed, Android and iOS: a point the portal refused, with no copy kept on the phone, now opens its sheet saying it was refused, with Delete and no Edit, since a refused point is never sent again.
- Improved: for someone whose share limits a layer to an area, the field apps can now refresh the related tables of that layer incrementally instead of downloading them in full each time. When the area or the parents inside it change, the app pulls that table in full once. Nothing needs doing on upgrade.

- Fixed, iOS: photos added while editing a record are released in the same step that queues the save, so a save that fails does not still send them, and only the signed-in account's own files are released. Photos left by an edit that was cut off are cleaned up the next time the app starts. For an owner or admin on a layer that limits people to their own records, the own-edit window now follows what the portal says about the account.
- Added: sign-in methods can now set roles from the provider's groups. In Admin > Security, choose a method, list the groups and the role each gives, and pick a role for people in none of them. It applies on every sign-in and the highest role wins. Mapping a group to admin needs an explicit confirmation. The sign-in guide covers Authentik, Entra, Okta and Keycloak. Nothing changes for methods you do not set up.

- Fixed, Android: saving a record with only new photos now shows in Recent as "Photo added", so a photo that fails to upload can be found.

- Self-hosted street basemaps now show their point-of-interest icons in the map editor and in map books, and town halls have an icon.
- Fixed, Android: deleting a record that was added on the phone and never sent no longer leaves its photos behind to upload for a record that does not exist. Related records added under a record being deleted are dropped even when the record is shown live from the portal.
- Fixed, Android: photos added while editing a record are released in the same step that queues the save, so a save that fails does not still send the photos. Photos left by an edit that was cut off are cleaned up the next time the app starts. A signature saved as plain text by an older version no longer reads as missing on a required question. For an owner or admin on a layer that limits people to their own records, the own-edit window now follows what the portal says about the account.
- Fixed: in rare cases a feature deleted at the same moment an older edit of it was saved (for example an offline edit syncing late) could stay in the fast current-features table until the next repair. The table now waits for the other writer of the same feature before it decides. Nothing needs doing on upgrade.
- Map labels on every basemap now use the fonts bundled with the portal, so no map depends on a third-party font server. Map books no longer stall when a style names the portal's public address for fonts and icons, and the arrow tip on drawings is drawn as an icon instead of a text character.

## [2.4.0] - 2026-12-13

Minor release. Offline imagery basemaps, a Collect list that starts a record from the exact symbol, travel time and grouping additions to What's Here, clearer maps in the field apps, and fixes.

- Upgrading: two small database changes run on upgrade (offline imagery basemaps and share levels). Nothing else needs doing.

- Breaking: an edit share on a data layer now covers its records only. Changing fields or settings needs the new Manage share. Existing edit shares on maps, dashboards and other items became Manage.

- Breaking: people who are not signed in no longer see login names or user ids of other people on public content. The owner of a public item shows as their full name (or "Member" when they have none) with their avatar, instead of the login name, which is often an e-mail address. This applies to the public item and item list routes, the OGC API Records and citation exports. In comment threads on a public item, an author with no full name shows as "Member", and `createdBy`, `authorId` and `resolvedBy` are no longer sent. In a public map's markup, a drawing set by a signed-in person no longer carries `authorId`, and its author name is their full name or "Member". Signed-in readers are unchanged.

- Breaking: reads of a public layer by someone who is not signed in no longer include `_created_by` and `_edited_by`, the ids of the people who created and last edited each feature. This covers the public features, GeoJSON, search and paging reads, open data downloads, and the OGC API Features items. The created and edited times are still there. Signed-in reads are unchanged. If a script of yours read those two properties from a public layer without signing in, sign in for that read.
- Map popups show a feature's related records (a request's work log, a site's visits): the newest five entries of each related table appear under its attributes, for signed-out visitors of a public layer too. The popup no longer prints the first characters of an id when it cannot look up who created a feature.
- Data collections: sharing a collection is now enough to collect with it. The people it is shared with can add, edit and delete records within what the owner allows, on the layers the collection uses, without a separate share on each layer. The Android and iOS apps offer Collect, Edit and Delete only where the person is allowed to.
- Field apps (iOS and Android, beta): records waiting to be sent show their photos, voice notes and files, adding a file works on iOS, iOS shows why a record has not gone, and a large upload is no longer cut off partway.
- Offline imagery basemaps: the owner of an offline area picks which basemaps to save with it, from allowed imagery sources or their own uploaded tile cache, with size estimates and limits, and can change the choice later. The Android and iOS apps list each saved basemap and show which ones are available offline.
- Field apps: the Collect list has a row for each symbol class of a layer, such as each barrier type, with a filter. Tapping a row starts the form with that value already filled in.
- Field apps: the Layers sheet shows each layer's classes with their symbols. Tapping where several features overlap lists them all to choose from.
- Field apps: map labels are larger and easier to read. Saved maps with small label settings are drawn at a readable size.
- Field apps (iOS and Android, beta): the collections list shows a small picture of each map, has search, and can be filtered by sharing group. A failed or cancelled refresh keeps the list you had, and the apps say "Download for offline use" before a collection is on the phone.
- Live collections open on the extent of their data.
- What's Here: a travel time report has a band table (one row per band plus a total) in the panel, PDF and CSV, and a report can group by two fields.
- Map markers are sharper at high zoom, cover each other cleanly, and no longer flash as circles while their icons load.
- Dashboards that follow the map no longer stall when panning quickly, and chart tooltips are readable in dark mode.
- Admin > Operations has a setting for the number of features in a map tile, so dense polygon layers no longer drop features.
- Faster map tiles: portal tile responses are passed to the map as they arrive.
- Upgrades: `deploy.sh` downloads the published images instead of building them on the server. Set `GG_BUILD_ON_BOX=1` to build locally as before.

## [2.3.0] - 2026-12-12

Minor release. Map books (printable PDF map books, on by default), faster dashboards on large layers, a fix for a crash on very large layers after an upgrade, open data pages, getting street map data from the portal, and field app fixes.

- Breaking: the public catalog feed (`catalog.json`), the OGC API Records endpoints and the MCP server's `search_catalog` tool now list only public items that are marked Open data, which needs a license. This applies to every install, with no setting to turn it off. A public item that is not marked drops out of those lists, though it stays reachable at its own address. If you harvest the catalog or search it from an assistant, mark the items you want listed as Open data in their edit form.

- Breaking: Area-limited shares: a table (a layer with no geometry) in a shared item can no longer be read by a signed-in person whose access to that item is limited to an area, because table rows have no location to clip. Such a table now shows as not found for them. Owners, admins and unrestricted shares are unchanged.

- Breaking: Public layers clipped to a region: a table (a layer with no geometry) in the same item was still served in full to anyone, because table rows have no location to clip. Public reads of such a table (features, search, aggregate, paging, extent, OGC items, the ArcGIS-style FeatureServer query, a related-table filter that uses it as the parent, and expressions in anonymous tiles) now return not found or are refused while the item is clipped. Signed-in readers are unchanged. Related tables of a clipped public layer therefore no longer show to anonymous visitors.

- Upgrading: a few small database changes run on upgrade (for open data pages, assistant sign-in tokens, map book jobs and the check on the current-state table). Nothing else needs doing. If a very large layer crashed portal-api after you upgraded to 2.2.0, this release fixes the cause; you can then remove `FORM_PHOTO_BACKFILL: "off"` if you had set it.

- Map books: make a printable PDF map book from a map. Choose what the pages cover (the screen, around a layer, one page for each feature, or along a line), and the book gets a cover, an overview map, a north arrow, a scale bar, true map scale, and an index at the back that lists each name once with every page it is on. The dialog warns before it starts if the basemap cannot be printed. Books are on by default; set `PORTAL_MAP_BOOKS_ENABLED=0` to turn them off. A help page and operator notes (docs/map-books.md) explain the limits.
- Dashboards on large layers: the numbers on a dashboard (indicators, charts and the like) now read the table that holds each feature's current state, once the worker has filled and checked it for that layer, instead of working it out from the whole edit history on every request. Layers not yet filled, reads at an earlier date and shares limited to a person's own records work as before. `FEATURE_CURRENT_READS=0` turns it off. The worker also checks a finished layer against the log again every few hours (`FEATURE_CURRENT_RECHECK_MS` sets how often) and goes back to the old way for a layer that no longer matches until it is repaired.
- Large layers: the one-time photo registration that runs at start-up reads a layer 500 features at a time without their shapes, remembers its place inside a layer, and skips a layer that has stopped it three boots in a row, with a warning that names the operator command to run it by hand. A 355,000 feature layer used to run portal-api out of memory on every boot.
- Map labels: the web map, print preview and drawing overlay ask for the Noto Sans label font that the portal's own street basemap ships, instead of Open Sans, which every label request missed with a 404.
- Text widgets and reports: text widgets in apps show numbered lists, headings above lists and links to pages on the same site. A report prints a date field as a date, and drops the header row of a table whose header is all empty. Signed-out visitors can read the map icons they need.
- Map books in your language: the words the PDF prints (header and footer lines, cover, Overview, the index note) and the scale labels follow the language of the person making the book (English, German, Spanish, French or Brazilian Portuguese), and units read in that language.
- Field apps (iOS and Android, beta): iOS has Scan to find, which looks up an asset from its barcode tag, on downloaded and live collections. An edit form on iOS lists a record's photos and can delete one, and takes new photos for photo questions without replacing the stored ones (Android got the same fix). Records in view summarizes each row from the form's answers, and iOS no longer sends the sign-in token to another host if a request is redirected.
- Server errors: a page that fails to render on the server now says so in plain words with the error code, and reloads once by itself in case the portal had only just started.
- Basemaps: a basemap whose style, fonts and sprite are stored on the portal now draws in the iOS and Android apps, which used to show it black. A self-hosted PMTiles basemap no longer draws grey in the map editor.
- Field apps (browser, iOS and Android): when a form has a photo question, that question is the one place to add photos. The record's own Photos section no longer offers a second Add photo, and lists what the record already has under "Other photos on this record", where a photo can still be deleted.
- Field apps: the photo viewer swipes between photos, and has previous and next arrows.
- Field apps (iOS and Android, beta): a collection that is only forms lists its point layers on the start screen, and a point layer opens its form with no map, where the location question places the point. Deleting a feature on iOS says which related records go with it.
- Sign-in and access: a first login for a member made before they had a login needs a verified e-mail that matches. Accepting an invitation attaches the login to an existing member with that address. A removed member can rejoin by a new invitation. A table (a layer with no shapes) of a related-records layer shared with an area limit can be read through its parent: a reader sees a child row and its attachments only when the parent lies inside their area. Public file items such as a stored basemap style load for signed-out visitors again, and signed-out visitors no longer see errors from the assistant status and map icons calls.
- Assistants: a repeated refresh token inside a short grace window is accepted once, and a second replay ends the grant. Approving, stopping or undoing assistant edits needs a portal sign-in.
- Open data and travel time: anonymous open data downloads wait up to 8 seconds for a free slot and a build stops after 2 minutes (`OPEN_DOWNLOAD_WAIT_MS`, `OPEN_DOWNLOAD_BUILD_MAX_MS`). One person can start at most 6 travel time batches an hour, and the busy message says who holds the slot.
- Uploads: aborting a tile upload removes the file only when nothing else uses it.

- Get street map data from the portal. Admin > Import a big tile file has a new section: draw an area on a map (or pick a country or state), check its exact size, and the server downloads just that part of the Protomaps street map into the import folder, with progress, cancel, a disk-space check, and an option to import it as a tile layer when it finishes. It needs the import folder mounted writable and the server able to reach the source (`PORTAL_BASEMAP_PMTILES_URL` points it at your own copy).

- Search engines: sitemap.xml now lists the open data catalog (`/open`) and every open dataset page, and robots.txt allows `/open` (except on a public test instance).

- Open data pages. A public data layer with a license can be marked **Open data** in its edit form (owner or admin). It gets a public page at `/open/<item>` with a map, a table preview, its fields and license, and downloads as GeoJSON, CSV, Shapefile and File Geodatabase, plus links to the OGC API. `/open` is a searchable catalog. The public catalog feed (`catalog.json`) and OGC API Records now list open data layers only, so public items that are not marked open data drop out of them. New license choice: Public domain (US Government work). New settings: `OPEN_DOWNLOAD_CONCURRENCY`, `OPEN_DOWNLOAD_MAX_FEATURES` and `OPEN_DOWNLOAD_MAX_GDAL_FEATURES` limit anonymous downloads. Database: items gain an `open_data` column.

## [2.2.0] - 2026-12-10

Minor release. Big tile uploads and a server-folder import, travel time areas for a whole layer, invitations and a guest role, placing an image on the map, an AI assistant and assistant connections (both off by default), deleting photos in the Android beta, and removal of basemaps that no longer work.

- Breaking: the MCP server's result shapes changed. `list_items` now returns `{items, total, offset, nextOffset}` instead of a bare array, `get_item` returns an outline of the data blob (`dataSummary`) unless you pass `include: "full"`, and `read_layer_features` returns 100 features by default, not 1,000. If your own agent or script reads these results, update it. The MCP tool surface is public under docs/VERSIONING.md, so this should have waited for a major release; it ships now because the old shapes hid truncation and the server has few outside users.

- Upgrading: two things run in the background after you upgrade. An unedited copy of each removed basemap is moved to the trash (see Basemaps below), and the worker fills a new table that holds the current state of every feature, one data layer at a time. A large install may see extra database work until it finishes, and an operator can give a layer the worker gave up on another try. `FEATURE_CURRENT_WORKER=0` turns the job off.

- Invitations and guests: admins can invite people by e-mail, and the invited person gets a page to accept. A new Guest role sees only what is shared with them, gets a shared-with-me home page and a trimmed menu, and can open attachments on what is shared. The number of guests is capped per organization.
- Place an image on the map: match a few points on a scanned map or picture to places on the map, adjust the placement, and use the result as an image layer.
- Assistant connections: Admin, AI has a switch (off by default) that lets Claude, ChatGPT or another assistant connect to the portal over OAuth at `/mcp`. People approve each connection on a consent page, see their connected apps, and get a notice for a new connection. The help pages explain how to connect from a pasted portal address.
- Assistant in the portal: a chat drawer that answers questions about a layer with real data tools. It is off by default and runs on the organization's own AI provider key, with daily caps, a usage readout and an audit trail.
- Assistant create and edit: both are off by default and behind switches. An assistant can create a layer from rows or from a layer query, and it can plan edits to existing data (update, add and delete rows by id, map values, update where). Edits wait on the Assistant edits page, where a person reviews, approves, stops or undoes them, and a layer's owner must opt the layer in.
- Calculate Field can create the destination field. Map popups show pick-list labels instead of stored codes. In the App Builder the Bound map picker shows readable map names and new Legend widgets default to panel mode.
- Sign-in: when the identity provider fails, the sign-in page stops and says so. The update notice no longer offers 2.1.x patch releases to a build from main.
- Operators: opt-in continuous backups with point-in-time restore, an optional outside S3-compatible object store, Keycloak cookies marked Secure behind an external HTTPS proxy, a configurable geocoder build memory budget, search and geocoder index changes run in owner-rights functions, and a tested rollback for the row-level security lock.

- Basemaps: the built-in Positron, Voyager, Dark matter and USGS Imagery Topo basemaps are removed. Carto now stamps "API KEY REQUIRED" across tiles served without a key, and USGS retired the Imagery Topo service on 2026-11-16, so none of them could show a map. New organizations get OpenStreetMap and Satellite (US only). On upgrade, an unedited copy is removed from each organization (it goes to the trash, so an admin can restore it), and any map, dashboard or app that used it switches to the organization's OpenStreetMap basemap. A copy an admin edited, for example to add their own key, is left alone, and any organization can still add its own Carto or other keyed basemap.

- Tile layers: replacing a tile layer's file (a new upload on the layer, or Replace in Admin > Import a big tile file) now removes the previous file from storage once nothing uses it, so an 80 GB replacement no longer leaves a second 80 GB copy behind. The layer keeps its address, so maps and styles that use it keep working (#1373).

- Tile layers: Admin > Import a big tile file brings in a tile file that is already in a folder on the server, such as an 80 GB worldwide basemap archive, without sending it through the browser. Set `PORTAL_TILE_IMPORT_DIR` to the folder (mounted into the portal-api container), pick the file, and choose a new layer or replace an existing one. It shows progress, leaves the original file alone, and only ever reads that one folder. The free-space check can be pointed at the disk that holds tile storage, or turned off, with `PORTAL_TILE_STORE_DISK` (#1373).

- Tile layers: browser uploads now go up in resumable parts (#1373). A dropped connection or a closed tab no longer starts a big file over: choose the same file again and only the missing parts are sent. Files over 5 GB work on any storage. The size ceiling is now a setting, `PORTAL_TILE_LAYER_MAX_GB` (default 8), so an operator can accept a worldwide basemap archive. A `.pmtiles` upload needs only room for the file itself plus a margin, not working space, and the server now refuses a file that cannot fit before the upload starts. Uploads left unfinished for two days are cleaned up automatically.

- Travel time: areas for every place in a layer (#1359). In a point layer, or a table with longitude and latitude fields, Analyze now has **Travel time areas for every place**: up to 200 places, driving, walking or cycling, from or toward each place, for up to four times. A background job draws them and saves one new polygon layer (one area per place and time, with the place, minutes, mode and direction on each). You can close the page; coming back shows the progress. One batch runs at a time per organization, and **Stop** saves nothing. `TRAVEL_TIME_BATCH_CONCURRENCY` (default 1, up to 4) sets how many areas the worker asks the routing engine for at once. Portal API: `POST /api/travel-time-jobs`, `GET /api/travel-time-jobs`, `GET /api/travel-time-jobs/:id` and `POST /api/travel-time-jobs/:id/cancel`.
- Travel time (What's Here): you can type an exact number of minutes from 1 to 60, choose the direction (from the point, or the area that can reach it), and the outline of an area is easier to see. Downloading an area now saves every time band as its own feature with its minutes, instead of one outline.
- MCP server: five more tools. `geocode` (address to point, through the portal's geocoder), `isochrone` (travel-time area from a point, when routing is set up), `whats_here` (summarise many layers, or every data layer of a map, for a point and radius, a shape or a drive-time area in one call), `list_tools_for_layer` (saved Tool items that can run on a layer, so `run_tool` can be used without guessing) and `save_osm_query_as_layer` (the portal runs an OpenStreetMap query and saves it as a private layer, instead of the model re-sending every feature). Portal API: `POST /api/osm/save-as-data-layer` also takes a `query` in place of `features`; it runs through the same checks and caps as `GET /api/osm/query`, refuses a query with no matches and adds the OpenStreetMap credit to the layer description.
- Search: the Build search indexes action now fills a table instead of building an index on the observation table for every searchable field. It no longer stalls feature edits while it runs, and search results are the same. Layers already indexed switch over the next time the action runs, and their old indexes are dropped then. A layer imported from an organization archive needs the action run once, as before.
- MCP server: it can now answer questions about data, not only find items. New tools: `describe_layer` (fields, types, pick lists, a live count, extent), `query_features` (filter, sort, choose fields, as of a past date; 50 rows and no geometry by default, with the real total when it truncates), `aggregate_features` (count, sum, average, minimum, maximum, grouped, histogram), `find_features`, `get_feature` (with related records) and `describe_map`. Each is a thin call to the same portal routes the web app uses, so a person's geographic limit, boundary clip and own-rows scope apply to the numbers. Results carry a `url` to the item's page. Provider keys the portal fills into keyed basemaps are stripped from everything the server returns. Portal API: `features-page` takes `fields` (return only those properties) and `geometry` (`centroid`, `bbox` or `full`, attached to the rows after the limit), and an unknown field name in `where`, `fields` or an aggregate now lists the layer's real fields in the 400.
- MCP server: fixes and a breaking change to result shapes (the tool names and result shapes are versioned public surface). `list_items` now returns `{items, total, offset, nextOffset}` instead of a bare array, so an agent can tell 25 results from 25 of 4,000, and it takes `offset`, `bbox`, `mine`, `ownerId` and a `types` list. `get_item` returns an outline of the `data` blob (`dataSummary`) by default; pass `include: "full"` for the whole blob, which is trimmed to the outline with a note when it is over 60,000 characters. `read_layer_features` now defaults to 100 features, not 1,000. Results are compact JSON rather than indented. The item type list is no longer a stale copy (`point_cloud` and `script` can now be listed, and a spec fails if it drifts from the server's list), every tool's JSON Schema is generated from the same zod schema that validates it so nested inputs such as `tagFilters` and `conditions` carry their real shape, every tool declares read-only, destructive and open-world hints, the server sends short instructions on connect, and the server reports the release version (it was fixed at 0.1.0). The tools now sit in a transport-free registry (`registry.ts`) behind the stdio entry point. `GRATIS_GIS_WEB_URL` is a new optional variable for the portal's web address.
- Download all attachments on a layer now streams the zip to the browser as it is built. The download starts at once and the server no longer needs temp disk space equal to the whole zip (#1078).
- A decimal field that declares its digits (for example 6 digits with 2 after the point) now refuses a value that does not fit, with a message that says how many digits it holds, instead of saving it and leaving exports to cut it off (#1263). A value you type is never rounded; a computed one (a calculated form answer, Calculate Field) is rounded to the declared digits after the point, and Calculate Field now says why a row was left as it was. Records already saved are not touched; the rule applies when a value is written. Field apps pick it up with their next update.
- Form photos taken on the map path now get attachment rows like any other attachment (#1135). They count in storage totals, show in a feature's attachment list and in download-all, and survive cleanup because the registry knows about them. Saves register them as they happen, an edit that drops a photo removes its row (the stored file is left for the cleanup sweep), and photos saved earlier are registered once in the background after upgrading. `operator photos:register` re-checks or repeats that with a dry run first. A form photo is an answer on its record, so the single delete refuses it ("edit the record to remove it") and delete-all keeps those photos and reports how many. `operator photos:register --force` catches up any photo a save could not register at the time.
- Form designer: a question whose "visible if" leads back to itself through other questions (for example A shows when B is filled, B shows when A is filled) now shows a warning in its properties. Which of them shows in such a ring is arbitrary.
- Uploads: a person can now hold at most 100 upload URLs they have not used yet in an hour (they are told to retry after a minute). Before, someone with only view rights (a guest included) could request upload URLs without limit and leave files that were never attached. Uploads that were registered do not count, so syncing a large batch of photos is never slowed.
- Attachments: registering the same uploaded file for the same feature twice (a phone retrying after a lost response) now returns the attachment that already exists instead of recording a second one.
- Renaming a layer field now also carries into derived layers and report templates. A derived layer's filter and calculate expressions, buffer, top-n and contour fields, aggregate group-by and measured fields, and the columns a join keeps follow the new name, up to a step that defines that name afresh. A derived layer that passes the field through carries the rename on to the maps, apps and further derived layers built on it. A report template's `{{field}}` placeholders and expressions follow too. Tools and scripts that still seem to use the old name are listed for you to check; print templates carry no field names.
- Renaming a layer field no longer stops at 100,000 features. The layer is read and rewritten a page at a time, so a layer of any size can be renamed; a very large one takes a while, and if the request times out the rename keeps going, and saving again finishes any rows left.
- Renaming a layer field now carries through to what uses it. After the values move, maps (symbology, filters, time filters, popups, labels, search, expression fields and relates), forms (the question's column), editors (editable fields and feature templates), apps (source filters and the widgets that read the layer) and geocoders (search fields, result fields and label) follow the new name, each saved with an undo snapshot and only if nobody changed it meanwhile. After saving you see what was updated and what could not be, and which derived-layer, report, print, tool and script items still seem to use the old name so you can fix them by hand; items you cannot see are counted, not named. The layer's own tile field list follows the rename too.
- Docs: the repo-layout trees in the README and the setup guide now list the Android and iOS apps, the Python client and the field engine, and describe the MCP server the same way in both.
- Field app (browser): the centre pin took the colour of a layer's first category, not of the one picked, on a layer with a unique-values renderer. It now takes the picked category's colour (and a copied feature's own category).
- Field app (browser): the pin could not snap onto the line or polygon still being drawn, so a line could not end on its own first vertex. It now snaps to that shape's earlier vertices and edges as well.
- Database: a user record now has an optional `subject` (the sign-in's identifier, filled in the next time the person signs in).
- Android field app (beta): deleting a feature that has related records now says which go with it ("Sampling visits (3)") and asks to Delete all; the portal deletes them together, and records added on the phone and not sent are dropped with it. A related table set to refuse such a delete says so instead. A related point layer can be added to from its feature's details: the point starts at the GPS fix (or on the feature) on the map with its form open. Chips at the top of the details jump to each related table. A related table on a feature the map shows for reference only no longer offers Add.
- Date fields: a date field can now include the time of day. Turn on Include time in the field's settings when you build a data layer. The value is stored with the device's UTC offset (for example 2026-12-06T14:40:00-05:00), so it names one moment, and each person sees it in their own time zone. The web editors, the browser field app and the Android field app show a date and time picker for such a field. Dates already stored stay as they are, and a field without the switch is unchanged. A write through the API to a field with a time must include an offset (or Z).
- Android field app (beta): related records. Tapping a feature shows one card per related table with its count and the newest three records (records added on this phone and not yet sent come first, marked Not sent), See all for the rest, and a button named for what you add ("Add sampling visit"). The form says which feature the record is for, and the record carries that feature's key, so it works offline too: downloading a collection now brings its related tables with it. Tapping a related record opens it, and Back returns to its feature. Related tables are no longer offered as forms of their own on the collection page.
- Filters: date comparisons now read a stored date the same way everywhere (the shape `YYYY-MM-DD` at the start of the text, nothing more), so a stored value such as `2024-02-30` or one with a leading space no longer matches in one place and not in another. A filter on a year before 100 (for example 0050) now works.
- Field app (browser): related records. Tapping a feature shows one card per related table with its count and the newest three records, See all for the rest, and a button named for what you add ("Add sampling visit"), with chips at the top that jump to each card and to Attachments. The related record's form says which feature it is for, and after Submit you are back on the feature with "Add another". Related layers are no longer offered under + on their own, since the portal refuses a related record with no feature. "Photos and files" is now "Attachments", and a file that is not a picture shows its name.
- Related tables: a related record's link to its feature is now checked. Adding one without a feature, or pointing it at a feature that does not exist, is refused with a message that says so, instead of saving a record no feature shows. Deleting a feature that has related records now asks first: the portal answers with the count per table, and deletes them together once you confirm. On the Structure tab, each related table has a new Related tables card: what one record is called (the field apps will say "Add sampling visit"), what happens to its records when their feature is deleted (delete them too after a warning, don't allow it, or keep them unlinked), and how a feature lists them.
- Python client: `add_features` now accepts plain GeoJSON Features. It used to send their `"type": "Feature"` and `id`, which the portal refuses, so the README's own example failed with a 400. The docs now show `geometry`, `properties` and an optional `globalId`, and the help page's example reads `result['appended']`.
- Import from ArcGIS: the sign-in now checks that it returns to the portal's own address, the same check Send to ArcGIS has, and refuses to start when the portal's own address is not configured.
- Send to ArcGIS: the sign-in now checks the return address against the address you are using the portal at, and refuses to start when the portal's own address is not configured, instead of accepting any https address.
- Data collections: the Editing your own records limit is now off by default. A collector whose edit access covers only their own records can change them at any time, as before 2.1.0. Choose 1, 7, 30 or 90 days, a year, or never on the data collection's page to limit it. A data collection that already has a window set keeps it; one that never set it, including every existing one that got the 30 day default in 2.1.0, has no limit again. The Android field app follows the same default.
- Background jobs: the connections that hold the cron and job-worker leader locks now use TCP keepalive and a 10 second query timeout, so a half-dead connection can no longer hold a lock while no other worker can take over.
- Download all attachments on a layer is now limited so it cannot fill the server's disk: it refuses a layer over 4 GB (`ATTACHMENT_ZIP_MAX_MB` changes the limit) with a message that says so, runs two at a time (`ATTACHMENT_ZIP_CONCURRENCY`), allows three requests a minute, and checks the disk has room first.
- Android field app (beta): the "Not downloaded" notice on a collection drawn from the portal can now be dismissed, and it says the map is live and needs a connection, with Open collection to go and download it for offline use.
- Android field app (beta): the map's Layers sheet has two tabs, Layers and Basemaps, so the basemaps are no longer lost below a long layer list. Basemaps show as cards with a small picture of each (a tile or a small render of the style, kept for offline), its name, and a tick on the chosen one.
- Android field app (beta): the compass (north arrow) button moved from the top right into the bottom thumb stack with Layers and My location (bottom left when left-handed), so it no longer crowds the Navigate card.
- Android field app (beta): a sign-in refresh that was still in flight when someone signed out (or signed in as another person) can no longer write the previous person's tokens back, so the next launch no longer restores them.
- Android field app (beta): the streaming panel says "1 fix skipped" (not "1 fixes"), the accuracy warning names the required accuracy instead of blaming the collection, the "no basemap" notice no longer covers the My location button, and Offline areas no longer shows a stray OK after a clean download.
- Travel time: a finished build now keeps only the packed tile file, not a second extracted copy of the same data (about half the disk it used). A routing container that restarts no longer marks a build failed while another routing process on the same volume is still running it (it checks the heartbeat first). The API also stops sending a `search_cutoff` the routing engine ignores; the start-point check is unchanged.
- Field web app: tapping a point that was captured below the collection's GPS requirement shows a note at the top of its details, "Captured below the GPS requirement (8.2 m). Flagged for review."
- Android field app (beta): while placing with the crosshair, tapping the map brings that spot under the crosshair (drag still works), with a one-line hint. Snapping still applies.
- Android field app (beta): the chips on a collection card now line up on one row height, and the "N drafts" chip opens that collection's drafts instead of the map.
- Android field app (beta): a collection card shows how many edits are waiting to send (amber when something needs you) and opens the Outbox when tapped. The web field catalog already had this chip.
- Android field app (beta): TalkBack now reads which question a date or time button belongs to ("Inspection date, date: 2026-12-05").
- Android field app (beta): placing a point, line or polygon vertex snaps the pin onto a nearby vertex or edge of any visible layer (12 dp reach, vertex before edge), and the pin ring turns magenta when it will. Account > Preferences has a Snap to features switch, on by default.
- What's Here: on a map with no data layers the Area figure now shows the size of the area you drew instead of a dash, and in Travel time a click elsewhere on the map now moves the start point instead of doing nothing until Start over.
- Android field app (beta): the offline areas screen shows free space on the device before a download, a check on ready areas, 48dp actions and a slimmer progress bar.
- Android field app (beta): Account has a Preferences card with a Theme choice (follow the phone, light or dark) and a switch to keep the screen on while the app is open, next to the left-handed switch.
- Android field app (beta): the Outbox opens with one sentence saying what is waiting on the phone (records and photos), groups rows under Needs you, Sending and Waiting, wraps its counts on a narrow screen, and says why Send all is off (no connection, or something needs you first).
- Android field app (beta): the layers sheet has a Basemap list when your org offers two or more basemaps, like the field web app. The pick lasts for the visit and applies while online.
- Android field app (beta): the + and - zoom buttons come back when TalkBack or another accessibility service is on, since pinching is not possible there. Everyone else still pinches.
- Android field app (beta): the + and - zoom buttons are gone (pinch to zoom). The map stops at zoom 20, and going to your location or to a feature no longer stays zoomed in tighter than 19, which could leave the map looking blank.
- Storage: when an upload finishes, its quota hold is now dropped in the same transaction that writes the usage ledger row. Before, an upload racing with a finishing one could see the bytes counted twice and be refused with room to spare (#991).
- Android field app (beta): a point you just sent keeps its creator and its server version, so you can edit or delete it before the next sync, and a download that is running while you send no longer drops it.
- Android field app (beta): a point you submit stays on the map and opens in the details sheet after it is sent. It was dropped from the phone as soon as it was sent, so tapping it said "no longer on this device" and it was gone after leaving the map.
- The data collection page has a GPS accuracy setting. Saving a requirement adds two columns, GPS accuracy and Below GPS requirement, to the layers with a shape the collection collects into, so points captured below it can be filtered like any other column. Only the layer's owner and organization admins can change those two columns on anyone's record, or fill them in bulk with Calculate field. Anyone else can change them only on a record they created.
- A data collection can set the GPS accuracy it requires, in metres. A person may make it stricter on their own device, never looser. A point captured with a worse fix, or with no fix, can still be saved after a warning and is flagged in its `gps_below_requirement` column for later review. This change adds the setting, the shared rule and the server-side flag; the warning in the field apps follows.
- Android field app (beta): More > Saved today lists what this phone saved today, newest first, with whether each is sent. Tap one to zoom to it and open it.
- Android field app (beta): the phone remembers what it saved for 30 days (database version 10), the base for a recent-submissions list on the map.
- Android field app (beta): the map buttons (layers, locate, zoom, compass) are 56dp, as big as the Add button, so they are easier to hit with a glove or one thumb.
- Android field app (beta): tap a layer's name in the layer list to zoom the map to it; the switch on the right turns it on and off.
- Android field app (beta): a collection that has no map is left out of the Collections list instead of failing to download.
- Android field app (beta): a downloaded collection has Remove from device on its page. It says what goes and how much space it frees, and when edits, drafts or photos have not been sent it counts them and asks a second time before deleting them. The collection stays on the server and can be downloaded again.
- Android field app (beta): after taking a photo for a record, the map comes back to where it was, at the same zoom, instead of jumping out to the whole collection.
- Android field app (beta): editing an existing record has the same Photos section, so photos can be added to a record after it was collected. They are held until Save, then uploaded as the record's attachments; a photo alone queues no property update. If the record already has photos on the server, the section says how many. Leaving without saving drops the new ones.
- Android field app (beta): every form has a Photos section for the record itself, whether or not the form has a photo question, with Add photo and From gallery. Photos are held on the device and uploaded as the new record's attachments. A layer that has attachments turned off shows no Photos section.
- Android field app (beta): the Collections home shows each collection as a card like the web app: a thumbnail tile with a green or grey status dot, a large title, a Manage chip in place of the three-dot button, and a chevron.
- Android field app (beta): the feature details sheet shows its "Queued" state as a pill, right-aligns values, gives Edit and Move full-finger height, and moves Delete apart below them.
- Android field app (beta): the camera is a dark screen with Done and a photo count on top, a position stamp over the preview, a large round shutter, and a brief "Saved" after each shot. It stays open between shots.
- Android field app (beta): removing a photo, file or recording from a form, clearing a signature, or removing a repeated entry asks first, with large Keep and error-coloured confirm buttons; the add buttons are larger.
- Android field app (beta): date and time buttons are larger and share the row evenly, with Clear underneath so nothing shifts.
- Android field app (beta): text, number and similar questions show their label above the box in the same style as other questions, instead of a small caption that floats inside it.
- Android field app (beta): a whole-number question with a small range (for example 0 to 5) has large minus and plus buttons beside its box.
- Android field app (beta): the choice sheet builds only the rows on screen, so a list of a thousand places opens quickly, and it lifts above the keyboard so search results stay in view.
- Android field app (beta): a dropdown question opens as a bottom sheet of large rows, with a search box when the list is long, instead of a small menu.
- Android field app (beta): the Clear button of a Yes and No question sits under the two answers, so answering no longer shrinks them or moves the other answer.
- Android field app (beta): form choice rows (radio, checkbox, Yes and No) are at least 52dp tall and full width, question labels are 15sp semibold, and typed text is 17sp, so they are easier to hit and read outdoors.
- Android field app (beta): the form's buttons are one full-width action row (Back and Next, or Submit) with Save draft below it, so Next is no longer squeezed into a narrow pill on paged forms.
- Android field app (beta): a line or polygon shows its length or area as you place it and in the form's Location bar (in feet, miles and acres for US locales, as the portal does), and Update Point and Use my location in the form can be undone.
- Android field app (beta): after you place a feature, the form opens in a half-height sheet over the live map, as in the web field app. The pin stays in view above it, and a Location bar in the sheet lets you move the point to the map centre or to your current position.
- Android field app (beta): scan a tag to find the asset it belongs to, and pick several pictures at once from the library.
- Android field app (beta): layer labels show on the map, the map reopens at the view each collection had last, and the layer on and off choices are remembered per collection.
- Android field app (beta): a Live or Offline copy pill on the map, cards that open straight in, an automatic switch to the offline copy when the connection is lost, and a bigger, easier to read feature details sheet.
- Android field app (beta): a collection that is only a form has a My submissions list.
- Android field app (beta): you can delete a photo a record already has, from the photo viewer or the edit form. Offline, the delete is sent when the phone reconnects, and the portal applies the collection's editing time limit.
- Android field app (beta): a List button on the map opens a sheet with the records in view: a live count, search, sorting, collapsible layer groups, and Zoom, Details and Navigate for the record you pick.

## [2.1.2] - 2026-12-06

Patch release. Same photo fixes as 2.1.1, plus prebuilt images are now published for the 2.1.x line.

- Release branches now pass the image publish gate, so prebuilt 2.1.x images are published (#1148).

## [2.1.1] - 2026-12-06

Patch release. Fixes the admin Purge orphaned uploads action deleting field form photos, and makes org archives and exports include those photos. Nothing else changes. Every version before 2.1.1 is affected, so upgrade before using Purge.

- Fixed Admin, Housekeeping, Purge orphaned uploads deleting form photos that were taken on the map and saved with a feature. The orphan scan now also reads feature attributes, so those photos are no longer listed or purged (#1128, #1129).
- Org archives and exports now carry those same form photos, and an import points each photo at its copied file. Before, an archive made from a portal with map-path form photos left them out (#1130, #1132).

## [2.1.0] - 2026-12-03

Minor release. Upgrading adds a 30 day limit on how long collectors can edit their own records (see Editing your own records below); everything else is additive. The upgrade script now wants about 20 GB free for building (on top of its safety copy) and stops with nothing changed if there is less. The Android field app is still in testing and is not released yet; the Android entries below describe work in progress.

- Fixed the sample data layers failing to open with "Cannot read properties of undefined (reading 'slice')". The data layer's Provenance section now copes with layers that have no importer or import date recorded (#1050).
- Android field app: a new look that follows the field PWA. Larger text (nothing under 13sp), the PWA's neutral greys with a pure black dark mode and teal accent, darker secondary text for reading in sun, Lucide icons, and 48dp touch targets. The first step of a redesign; the layout changes follow.
- Android field app: the bottom tab bar is gone. Collections is the home screen, in the style of the field web app: a large title, your account at the top left, the Outbox at the top right with a count while anything waits, and pull down to refresh. Tapping a collection that is on the phone opens its map; its three dots open its page (update, offline areas, drafts). The map has a back arrow, and Sign out is in Account.
- Android field app: the map has a proper header, as in the field web app. It shows the collection's name (tap it to switch collection), an Offline chip when there is no connection, a "Sync 3" or "3 queued" chip and a red "1 refused" chip that open the Outbox, and a More menu. The map controls are larger icon buttons below it, Layers is a sheet of large switch rows, and the GPS reading is a chip under the header. The map now draws under the status bar. On a phone the header chips shrink to an icon and a number so More always fits.
- Android field app: the map controls follow the field web app's thumb reach. Layers and Locate sit in a column just above the Add button at the bottom right, with zoom and the compass at the top right, and a Left-handed controls switch on the Account screen mirrors the column to the bottom left. The map's scale, logo and attribution move to the opposite corner so your thumb never covers them.
- Android field app: the GPS pill on the map now says where the position comes from (the phone's GPS or your receiver's name), the accuracy and a word for how good it is (Excellent, Good, Fair or Poor). The phone's GPS is read every few seconds while the map just sits there and every second while you place a feature or move a vertex, which saves battery. At 20% and 10% charge the map shows a notice, "Battery 18%. Send what you have.", with a Sync button when edits are waiting.
- Android field app: use an external GNSS receiver. Pair a Bluetooth receiver in the phone's settings, or plug a USB one in, then pick it on the Location screen (tap the GPS banner on the Map tab). Its position, with the receiver's own accuracy estimate and fix type (such as RTK fixed), is used for capture while it flows, and the phone's GPS takes over if it stops. The NMEA reader is the same code as the web app's, now shared. Not yet tested on real receivers.
- Android field app: a track log. Switch it on from the Location screen and the app records your route with the screen off (a notification with a Stop button shows while it runs), keeps tracks on the phone, and shares one as a GPX file.
- Data collections: a new Editing your own records setting limits how long a collector can change or delete a record they submitted, when their edit access covers only their own records. The default is 30 days; choose 1, 7, 30 or 90 days, a year, or never. The portal measures from the time it received the record, not the phone's clock, refuses an edit outside the window with a clear message, and the web field app respects it. Existing data collections get the 30 day default on upgrade, so if collectors revise older records, set a longer window. Owners, admins and people who can edit every record are not limited. The feature read also returns the time left (`_edit_window_remaining_ms`) for the Android field app to show.
- Demo reset: `infra/restore-golden.sh` no longer logs "could not add offline_access to the default role" on every run. It now reads the default role the same way `deploy.sh` does, and says so when the role already includes offline_access.
- Upgrade script: the free disk check now wants 20 GB for building (it was 6 GB), which matches what the point-cloud image needs at its peak, and offers to clear Docker's build cache when space is short. It looks again after the safety copy, before it builds anything, and stops with the old site running if there is still not enough room.
- Upgrade script: when an upgrade fails because the disk filled up, the automatic way back now frees space first (a reserve file set aside at the start and Docker's build cache) and keeps going even if its own log cannot be written. Before, it could stop halfway and leave you to run `--rollback` by hand.
- Operations: a new `PORTAL_DISABLE_SAMPLE_DATA=1` setting turns off the "Load sample data" and showcase seeders on a shared demo or test portal. The two API endpoints answer 403 and the buttons are hidden. Off by default.
- Help: a new Network requirements page under Admin, the same content as the network requirements doc, so it shows in the portal's Help and on gratisgis.org/help.
- Android field app: the form screen draws every phase 1 question type (text, numbers, choices, yes or no, date and time, notes, calculated values, photos and groups) from the shared form engine, shows the engine's messages under each question, keeps a draft after every change and queues the finished record.
- Android field app: the Map tab now shows a downloaded collection's layers over the web map's basemap, or over its prepared offline basemap when the device is inside an offline area, with zoom, compass, layer toggles and tap to identify.
- Android field app: tap a feature on the map to open its details sheet. From there you can edit its answers in the same form used to collect it (including adding photos), move its point, line or polygon vertex by vertex, or delete it. Changes queue and sync like new records, and a conflict with a newer web edit lands in the Outbox. Layers now draw with the colours, line styles and opacity set on the web map.
- Android field app: writes now name their data collection, so the server enforces the own-edit window, and the details sheet shows how long a record can still be edited (or that the time has passed) and hides Edit, Move and Delete once it has.
- Android field app: add a point, line or polygon from the Map tab. Pick a layer, then place it at the crosshair or at your GPS position (a point can average several GPS readings first). A banner shows the GPS accuracy, and the engine refuses a polygon that crosses itself. Every layer opens a form next (one built from the layer's fields when none is bound); the new feature shows on the map at once and is sent when there is a connection.
- Android field app: take photos with the camera and upload them as feature attachments after the feature has reached the server. Photos are kept in the app's private storage until then.
- Android field app: the first complete loop. Open a collection from the Collections tab, download it for offline use, open it on the map, add a point, line or polygon with a form and photos, and send everything from the Outbox when the signal returns. Backing out of a form keeps the feature as a draft, with the place it was set, on the collection's page. Discarding a draft and signing out each ask first. The developer buttons and placeholder screens are gone. `clients/android/FIELD-TEST.md` is a 15 minute script for trying it on a phone.
- Android field app: if only approximate location is allowed, the app now explains why precise location is needed before it opens the phone's settings.
- Android field app: each collection's page has an Offline areas screen. It lists the areas the portal prepared, whether each is on the phone and up to date, and its size, with Download, Update and Delete, and an Update data button that fetches only what changed since the last download. A download carries on when you leave the screen. Collections has a new Account screen with what the phone is storing (offline maps, data and forms, and edits waiting to send), per collection, plus Share diagnostics, which makes a text file about the app and phone with nothing you collected in it, and Sign out.
- Android field app: a collection you have not downloaded now opens on the Map tab while you are online, drawn from the portal and marked "online only", with a button to open its page and download it.
- Android field app: the background sync now tells the portal what is still waiting on the phone (which collections, how many edits, how old, and why one was refused), the same details the web field app sends, so an admin sees it on the Field Device Queues page. What was collected is never part of it.
- Android field app: forms now draw repeating groups (add and remove entries), signatures (drawn on the screen and saved as a PNG attachment), location questions (typed, or taken from the GPS), barcode and QR questions (scanned with the camera, or typed), pick lists (downloaded with the collection and kept for offline use), audio recordings and picked files. A form with page breaks is filled one page at a time with Back and Next, and a record started before the layer's fields changed shows a warning to review the answers before it is sent.
- Sign-in methods: Admin, Security, Add OpenID Connect can now read a provider's discovery address (its issuer address) and fill in the authorize and token addresses for you. You can also choose the role new people get on first sign-in, Viewer or Contributor (Viewer by default, so nothing changes unless you pick otherwise). A provider on a private network, such as a self-hosted Authentik, Authelia or Keycloak, can be allowed by listing its host name in the new `OIDC_ALLOWED_HOSTS` setting, which only the server's environment can set (#1031).
- Docs: a new guide, Sign in with your own identity provider, with the steps and recipes for Authentik, Microsoft Entra ID, Okta, Google Workspace, Authelia and another Keycloak. The `OIDC_ISSUER` comment in `.env.example` no longer claims it adds a provider (#1030).
- The public demo banner ("Public demo. It resets every day...") is hidden once you are signed in. It only ever shows on a test instance (#1037).
- Security: raised the `tar` override to 8.1.0 for two new advisories (GHSA-xm6h-2993-3ch9, GHSA-9hmx-4f52-v64x). It only affects the build of one dependency, not the running portal (#1033).

## [2.0.2] - 2026-12-02

Patch release.

- Backups: restoring a backup that holds feature edits (observation rows) no longer fails with `relation "feature_oid" does not exist`. The ObjectID trigger now names its table and sets its own search path, so a restore, the nightly demo reset and Admin, Backup, Restore all load every row. A new migration updates the trigger on upgrade.
- Backups: a backup taken on an install that began on a release before 2.0 carries the `postgis_tiger_geocoder` extension, which the 2.0 database image no longer ships. The restore now leaves it out when the server does not have it, instead of stopping, and the restore test does the same.
- Backups: `infra/restore-golden.sh` (the nightly demo reset) now loads data before it creates triggers, so a trigger can no longer fire while rows are loading.
- Docs: a new network requirements page lists the inbound ports for the standard and NAS installs, every outbound destination and what it is for, which ones can be switched off, and a firewall summary.
- Privacy: the API image no longer lets the Prisma CLI send its anonymous usage ping (`CHECKPOINT_DISABLE=1`). Earlier versions sent it at startup; the new network page says how to turn it off on those.

## [2.0.1] - 2026-12-02

Patch release.

- App builder: every block on the canvas now shows its type and title at all times, not only on hover or when selected, and a block that still needs a data source says which kind it is ("Indicator: needs a source") instead of the same red text on every block.
- Dependencies: tar stays on 7.x with its new advisory acknowledged, and minimatch is refreshed.
- Travel time: the build now shows download progress every 2% with megabytes done, and says that large regions take a while.
- Admin: Check Services no longer reports identity as down when Keycloak is served under a base path such as `/auth` (the NAS stack). The check now keeps the configured path.
- TrueNAS guide: how to download and run `nas-snapshot.sh` (it is not installed on the NAS), and which values to set again after pasting a new compose file. Installs on the `edge` image channel report the release version after a release tag.

## [2.0.0] - 2026-12-01

Major release. It adds travel time areas in What's Here (on a
self-hosted Valhalla routing engine), AI build and AI changes to maps and
apps, organization export, archive and import, export to ArcGIS Online and
Enterprise, custom app export and import, layers that refresh from a web
address, more basemaps, encrypted off-site backups, and editing from ArcGIS
Pro. Nothing in the public API was removed. The number goes to 2.0 because
the database, the deployment and the number of changes since 1.7 are
large.

**Upgrading from 1.7.x.** Read [docs/upgrades/1.7-to-2.0.md](./docs/upgrades/1.7-to-2.0.md)
first. Then run one command (the guide has it):
`curl -fsSL https://raw.githubusercontent.com/palavido-dev/gratis-gis/v2.0.0/infra/upgrade.sh | sudo bash -s -- 2.0.0`.
(1.7 does not have `infra/upgrade.sh` yet, so fetch it this way; once on 2.0
it is `./infra/upgrade.sh`.) It makes the safety copy of your data,
installs 2.0, checks it, and goes back by itself if the check fails.
A single-organization install needs no configuration change. Installs on
a NAS paste the new compose file; `infra/nas-snapshot.sh` makes the same
safety copy there (not yet run on a real NAS; tell us if it fails).

Changes to know about before you upgrade, each with what to do:

- Breaking: the Postgres container must be restarted once. `deploy.sh`
  does this. pg_partman's background worker is no longer loaded; the API
  runs the same maintenance hourly. Do nothing else.
- Breaking: `CREDENTIAL_ENCRYPTION_KEY` must be plain base64 that
  decodes to 32 bytes. 1.7 skipped stray characters in the key; 2.0 does
  not, and a key it cannot read makes every saved credential fail when
  it is used. Installs made by `bootstrap.sh` already comply. Check yours
  before upgrading (the guide has the commands).
- Breaking: the API, worker, script runner and point cloud worker stop at
  start if `GRATIS_TENANCY` is set to anything but `single` or `multi`.
  Leave it unset, which means `single`. Remove any settings you copied
  from an example file that you do not use.
- Breaking: a public feature read with no `limit` or `cursor`
  (`/api/public/items/:id/layers/:layer/features` and `/geojson`) now
  stops at 64 MiB or 60 seconds, with a 400 or a cut connection. Page
  through big layers.
- Breaking: an unknown paper size in a print template answers 400,
  including from an older saved template. Pick a supported size.
- Breaking: saving an item refuses a newly added reference to an item the
  author cannot read. Scripts that build maps or apps from other
  people's private items now get an error.
- The migrations add row-level security policies to the database. They
  do not apply to the table owner login a standard install uses, so
  nothing changes.
- The 32 migrations include one that can stop on bad data
  (`notification_type_default`, text to enum). The guide has a check to
  run first.
- Breaking: a NAS install pasted from `docker-compose.nas.yml` must paste
  the new file (compose revision 4). The Updates page says so.
- Breaking: ArcGIS Pro and QGIS ask to sign in again once, because their
  tokens use a new signing secret (`GRATIS_SIGNING_SECRET`, added for you).
- Breaking: the only tested way back to 1.7.x is a volume snapshot taken
  before you upgrade (`upgrade.sh` takes it for you). Down migrations are not provided, and the first 2.0 start
  upgrades PostGIS to 3.7, so 1.7 cannot start on the upgraded database
  (restoring an Admin, Backup archive does not help, because the Admin
  pages never start). Credentials saved on 2.0 are also written in a
  format 1.7 cannot read.
- The Postgres image moves from `postgis/postgis:17-3.6` to `17-3.7`, and
  the Keycloak image is pinned to 26.0.8 on the server stack.

### Added

- NAS stack: travel time can be turned on (#994). The `routing` service is in `docker-compose.nas.yml` behind a `routing` profile and stays off until you turn it on: add `COMPOSE_PROFILES=routing` to the stack's environment (Dockge or the command line) or, on TrueNAS, delete the `profiles: ["routing"]` line under `routing:`. Then pick regions in Admin, Travel time. The routing image is public. Tested at the engine level on Docker Desktop with the NAS compose file (download, a build of about 30 seconds, an area for a point, peak memory 985 MB). The Admin, Travel time page and What's Here were not yet checked on the NAS stack. Deleting the profiles line has not been tested on TrueNAS. To turn it off, stop the stack and start it again (a plain redeploy leaves a running routing container in place); the built data stays in the `routing-data` volume. See docs/truenas.md.
- One-command upgrade (#995, #1011): `infra/upgrade.sh` makes the safety copy of the database, stored files, backup archives and certificates, installs the new release, checks that it works, and puts everything back by itself if it does not. `--check` looks first, `--rollback <copy>` goes back later. Tested on Docker with a seeded 1.7.0 install: the upgrade took about 10 minutes, and a failed build, a failed migration, Ctrl-C, a closed terminal and a killed script all ended with the data intact. The `curl | sudo bash` form, Podman, a full disk during the copy and the NAS stack were not tested (the NAS has `nas-snapshot.sh`).
- A custom app or an app template can be moved to another install (#856). On the item page, **Export app** downloads one file with the app, its theme, the images it shows and a list of what it depends on (maps and layers with their field names and types), and **Import app** reads such a file, lets you match each map and layer to one on this install or skip it, lists any field the app reads that the chosen layer does not have, and creates a new app. Nothing is ever overwritten. The file holds no feature data, tokens or details of people. Widgets on a skipped layer now read "Needs a source" instead of "No layer bound". The file records its own format version, and an app saved under an older app schema is brought up to date on import.
- An organization admin can send the organization's feature layers and files to ArcGIS Online or ArcGIS Enterprise (#870, first part). The page is Admin, Migrations, To ArcGIS Online: pick a saved ArcGIS connection, tick what to send, read and agree to what signing in allows, sign in, run the dry run, then send. The admin agrees to what will be sent (this consent is separate from the import connection) and signs in to the ArcGIS organization with the authorization code flow, so the ArcGIS token never reaches the browser: it is kept encrypted on the server, used only for that export, and deleted when the export ends, is cancelled or expires. A dry run comes first. It reads everything here, sends nothing, and reports each layer's fields, feature and attachment counts, what was already sent, what changed since, what ArcGIS cannot take (values cut to a field width, a pick list that is a shared item, files over 50 MB or of a type ArcGIS has no item for), and anything this version does not send, such as maps and groups. The run then creates one hosted feature service per layer item (with schema, pick lists, data and attachments) and one ArcGIS file item per uploaded file. What was sent is remembered, so running again sends nothing that is already there; something changed here is left alone unless you choose "replace", which empties and refills the same ArcGIS layer so anything built on it keeps working. A run that stopped partway is rebuilt from scratch on the next run. ArcGIS throttling (HTTP 429 or 503) is waited out with backoff, honoring Retry-After. A new migration adds the `ago_export_job` and `ago_export_map` tables with row-level security.
- The ArcGIS export (#870) now also sends maps, groups and sharing. Tick "Maps", "Groups" and "Sharing" on the page, and the dry run lists each one. A map becomes a web map in ArcGIS whose layers point at the feature services that were sent, in the same stacking order, with its basemap, starting view, visibility, opacity, zoom limits, simple filters, simple, unique-value and class-break colours, and popup fields. What does not carry over (labels, icons, expression fields, time and boundary filters, zoom-dependent symbols, drawings, 3D terrain) is named in the report, and a layer whose data was not sent is left out and named. Groups are created with only the signed-in ArcGIS user as a member. Sharing puts items in the ArcGIS organization or in the groups they are shared with here, and never makes anything public. Running again skips what is unchanged and updates a changed map or group only when you choose "replace". Credentials in a basemap or service address are taken out of the web map, and a basemap that uses this install's own key is left out. Filters are sent so that "is not" keeps empty values and "contains" ignores case; one that cannot be said exactly is left off and reported. Group sharing removed here is removed in ArcGIS on the next run, and organization sharing that cannot be removed is listed. The consent statement gained a line about sharing, so its version is 3. People are still not sent.
- An AI change to a map or an app can be undone. After a change is applied, the panel offers "Undo this change", which puts the item back exactly as it was, including its title. The state before is saved first, so nothing is lost, and undo stops with a message if someone has saved the item since, instead of overwriting their work. Maps and apps now keep a saved state only for AI changes and their undos, not for every save in the editor.
- The custom app Filter widget can now compare as well as pick (#852). Set "Readers" to "Type a value and compare" and a number field offers equals, does not equal, more than, at least, less than, at most and between; a date field offers the same except "does not equal", plus "in the year" and "from the year on"; a text field offers equals, does not equal and contains. Dates compare by calendar day, so a record stamped late on the last day of a year is still in that year. You can fix the comparison and leave only the value open, or fix the value as well so readers only turn the filter on or off. Clearing the box removes the filter. Filters now combine: a filter widget no longer replaces another filter widget or a chart click, so a category pick and a threshold narrow the map, charts, indicators, lists and tables together (all of them must match). A chart click still replaces the previous chart click. Existing filter widgets keep listing values. A filter on a date field written in the layer filter or the API (for example `opened >= 2000-01-01`) now works instead of matching nothing.
- Travel time memory and disk figures for one state and for three states, so an operator can size the routing container before building more than one state.
- You can ask AI to change a map you made, in place. On a map's page, "Ask AI to change this map" takes a request such as "color it in 7 classes by height" or "make it 3D", and shows every value that would change before anything is saved. Approving writes the change to the same map, so its links, embeds and shares keep working, and nothing is duplicated. It can change a layer's style, color and 3D height, the camera tilt and rotation, and the map title; anything else it lists as something it could not do. If someone else saves the map after you ask, approving stops instead of overwriting their save. The same panel on a viewer app or a custom app adds or takes off tools (search, What's Here, legend, layer list, measure, print and the like), listing each one before it is saved; a new tool in a custom app goes in a free row under the existing ones, so nothing you arranged moves.
- AI build can ask before it plans. When a request is too open to plan well, the preview now returns one to three short questions, each with a few suggested answers you can click or type over, and the plan is made from your answers. You can skip them all and the model uses its best judgment. It asks at most once per request. Approving now refuses a plan made by a different version of the builder, and checks each reused layer by direct access, so a layer you can read but that is not among the most recent can be reused.
- Custom apps have a new Feature list widget: a scrolling list of one layer's features. Each row shows a title (a field, or an expression such as `concat({{name}}, ' (', {{status}}, ')')`), an optional second line and the layer's symbol, and the list can be sorted by any field in either direction. It follows the page filters, the layer's own filter, the time slider and, when the layer's data source is set to follow the map, what is in view, and it reads through the same server path as the attribute table, so sharing and row limits apply. More rows load as the reader scrolls. At the 5,000 row ceiling the list says so instead of stopping. Clicking a row zooms the map to the feature and opens its popup, and hovering a row outlines the feature on the map. It shows "No features in view" when nothing matches.
- What's Here can now find what is within a travel time (#857, part 3). A new Travel time mode starts from a point on the map or an address and draws the area reachable by car, on foot or by bike in one to four times (5 to 60 minutes) as nested outlines. Pick any of the times to see what every layer has inside that area. The PDF, the CSV and a saved outline say the mode, the time and where from, and the panel says plainly that the areas are estimates from road data and typical speeds, not live traffic. A point with no road nearby, or outside the regions an operator built, gets a clear message. The mode appears only when the install has built travel time data (Admin > Travel time) and its engine answers, so nothing changes for installs that have not set it up. It works in apps and for signed-out visitors on a public map, with the same limits as drawing an area. Answers already drawn are remembered for a few minutes, so switching back to a combination does not count against the rate limit.
- Admin > Travel time page (#857, part 2). An operator picks the regions travel time areas cover from a search or a map, sees the download size before building, chooses how often the data refreshes, builds it, watches the status and build log, and tries a drawn area from a point. The page says plainly that the areas are estimates.
- A travel time build that fails now reports why. The build log's colour codes used to make the status file unreadable, so a failed build looked stuck for six hours before saying it took too long. A build killed for lack of memory now says so.

- The travel time, managed geocoder and web address refresh loops now run in production. They used to wait on the scheduled-jobs leader, which the worker container never becomes, so a build requested from the admin page never started. They now elect their own leader.

- Travel time areas, first part (#857). An operator can pick regions and build travel time data inside the install (nothing is downloaded or global by default); the Admin > Routing page for this follows. The portal can then draw drive, walk and bike areas for one to four times from a point. The routing engine runs as one more container that stays off unless it is started with the `routing` profile on the VPS stack. A point with no road nearby, or outside the built regions, is refused with a clear message. Drive times come out 8 to 20 percent shorter than another engine we compared and have not been checked against real trips, so treat the areas as estimates. Travel time builds are limited to 1 GiB of map downloads (`ROUTING_MAX_EXTRACT_BYTES`) until larger builds are measured. The What's Here screen for travel time follows after that.
- AI build now shows its plan before it creates anything. Describing what you want returns a plan (the layers, map, form and app it would make, and what it left out) that you can read and edit: change the summary and titles, field labels, take out a layer field, the map, the form, the app or an app tool. Approve builds exactly that. Nothing is created before you approve, and approving makes no model call, so it does not spend the AI allowance; the plan is checked again as you, so an edited plan cannot reach a layer you cannot read. A style, 3D or app tool setting the checks do not accept is now left out with a note, instead of failing the whole build after the allowance was spent. Notes say whether you asked for it and the plan lacked it, or the plan or the data could not support it. The old single call (`POST /api/ai/build`) still builds in one step for scripts. The plan carries a version, and an app tool is an object so it can carry its own setting (an attribute table now names its layer).
- A custom app's header can now show a logo and wear the theme's header colors. In the app settings, pick a logo image (an uploaded file or a web address), give it alt text and an optional link, and tick "Hide the title text" when the logo already carries the name. A new "Use the theme's header colors" option paints the header bar and the page tabs with the theme's header colors, with the active tab marked in the header text color. The option is off by default, so apps saved before this look exactly as they did. The header bar also shows in the app designer's canvas now. The Aurora and Forest themes' header backgrounds are a little darker so their subtitles meet WCAG AA contrast, which slightly changes the header band of existing apps that use those two themes; a test now checks contrast for every built-in theme.
- A layer can now refresh itself from a web address on a schedule (#871). On a layer's item page, an owner or org admin picks an address and a format (GeoJSON, CSV with latitude and longitude or WKT columns, KML, GeoRSS or Atom, or an ArcGIS FeatureServer layer), how often to refresh (every 15 minutes to every week), and whether to replace every feature each time or update by a key field and leave unchanged features alone. A feed can send an access key as a header or in the address; the key is encrypted like other stored credentials and never shown again. "Check the address" reads the feed once, shows the columns and a few rows, and lets you match columns to layer fields. The layer's page shows the last refresh (added, updated, removed, unchanged), the last error and the next refresh. A refresh that returns nothing, returns something that is not the expected format, or would remove more than the set share of features (50 percent by default) is skipped and reported, and never empties the layer. Features are fetched through the same guard as other server-side fetches, so an address that points at a private network is refused. After three failures in a row the person who set the feed up gets an email and refreshes slow down. A feed reads up to 50,000 features and 64 MiB (`FEED_REFRESH_MAX_BYTES`); use the import wizard for anything larger. `FEED_REFRESH_ENABLED=false` turns the scheduler off. Each refresh first checks that the person who set the feed up is still active and is the layer's owner or an organization admin; if not, the feed is paused and the owner and admins are told. A new migration adds the `feed_refresh` table with row-level security.
- Worldwide satellite basemaps from your own provider account. When you add a basemap, you can now start from MapTiler Satellite or Hybrid, or Esri World Imagery. Each fills in the tile address and the credit the provider asks for, and you paste the key from your own account with them. The key is stored encrypted for your organization with the other stored credentials, is never part of the basemap's data, never appears in an export, a copy or a list for another organization, and is dropped if someone points the basemap at a different host. Your members and the people who open a public map with that basemap get the key in their browser's tile requests, because the providers require it there, so limit the key to your site's address at the provider. GratisGIS ships no provider keys, and each organization agrees to the provider's terms itself. Nothing changes for installs that do not add one of these.
- AI build can now color a map by the data, raise it in 3D, and put tools in the app, and it tells you what it left out. A layer can be styled in classes by a number field (natural breaks, quantile or equal interval, two to nine classes, a color ramp) or by its most common values. The breaks and values are measured from the layer's own rows, within what the person asking is allowed to read, and never taken from the model. A polygon layer can be raised by a height field (meters or feet) with a tilted map. An app can include What's Here, search, a legend, a layer list, an attribute table, measure, print and a basemap gallery; asking for What's Here, search, a layer list or a basemap gallery makes it a custom app, since the plain viewer cannot hold them. The plan has a "could not do" list, shown on the result page, for anything the build could not express, such as a layer it created empty (nothing to measure yet), values that do not vary, or a request outside what the build can set. A plan that names a field the layer does not have, class breaks on a field that is not a number, a count outside two to nine, or an unknown widget, ramp or method is refused before anything is created.
- People an organization import creates can now sign in. The importer
  makes them disabled with no sign-in account, so turning them on in
  Admin did nothing. The Users page shows a notice while people are
  waiting, and one button creates each sign-in account, turns the
  person on and emails a link to set a password. If the email cannot be
  sent the person is still turned on, and Reset password sends it
  again. Someone who already has an account, has no real email address,
  or whose address is taken by another account is left as they are.
  `operator org:import --apply --invite` does the same for everyone the
  import left waiting; add `--no-setup-email` for an org that signs in
  through SSO. Each invite is recorded in the admin audit log. Imported
  people are marked as waiting for an invite (new `user.pending_invite_at`
  column), so the Keycloak sync no longer treats them as removed from the
  realm.
- An Export page in Admin (Admin, Data, Export organization data) and a "Download my items" entry in the user menu. An admin can start an export of the whole organization in the layer formats they tick, or the full organization archive, watch its progress, download the finished zip through a short-lived link, and delete it. Anyone can export the items they own from their own page, and sees only their own exports.
- The public area endpoint behind What's Here can no longer be used to fill the database. The table holds no organization, so it counted against nobody's storage. It now stops taking new shapes past a row and size ceiling (`AOI_MAX_ROWS`, default 50,000, and `AOI_MAX_BYTES`, default 512 MiB), drops shapes nobody read back after six hours instead of a week, and allows one address 1,000 registrations and 16 MiB of shapes a day. Reading an area also no longer writes to the row on every layer, only on the first read and about once an hour after.
- Export all of an organization's data to one zip (#869). An admin
  asks for it (or anyone, for their own items), picks the layer
  formats (GeoJSON, Shapefile, File Geodatabase, GeoPackage, CSV with
  WKT), and portal-worker builds it in the background with progress.
  The zip holds every feature layer and table, attachments in a
  folder per layer and feature with a CSV that links each file to its
  feature, uploaded files as they were, a manifest of every item
  (owner, sharing, tags, settings), users and groups as CSV, and a
  README. Passwords, keys and tokens are left out. The finished zip is
  kept for 7 days (`ORG_EXPORT_RETENTION_DAYS`) and each download link
  lasts 15 minutes. This
  release adds the API (`/api/org-exports`); the admin page follows.
  See docs/data-export.md.
- Organization archive and import (#863). An admin can ask the export job for `formats: ["archive"]` and get one zip of everything the organization owns: people, groups, items with their settings and sharing, every feature layer as GeoParquet, attachments and uploaded files, comments, form answers, map icons and the audit log, with a manifest that lists every file with its size and SHA-256. Passwords, API key secrets, stored credentials, AI keys and ArcGIS Online tokens are never in it. The same job handles it, so a job that was interrupted carries on from the items it had already staged. `pnpm --filter portal-api operator org:import --archive <file>` checks an archive and prints what it would create, clash and skip, and writes nothing until you add `--apply`. It keeps ids that are free and rewrites every reference when one clashes, matches people by email (new people are created disabled until they are invited), loads features with COPY, runs every item through the checks a person's save goes through (a forged archive is refused), drops each script's record of who wrote its code so an imported script waits for its owner before it runs on a schedule, and removes everything it created if it fails partway. A run that was killed is cleaned up by running the same command again (every uploaded file is recorded as it goes up and rows are recorded only once they exist, so cleaning up never touches another import's rows, and `--resume` also clears a killed import of a different archive), and the same archive is refused a second time unless you add `--again`. The format is in docs/org-archive-format.md; an archive written by a newer major version is refused.
- A new check in CI (`pnpm check:prisma-batching`) fails when the API
  code uses `findUnique`, `findUniqueOrThrow` or the array form of
  `$transaction`. Prisma holds those calls for one tick and runs them
  together, which can run one request's query on another request's
  database connection. Use `findFirst` and `$transaction(async (tx) => ...)`.
- A second check (`pnpm check:find-where`) reads the types and fails when
  a `findFirst` filter can get `undefined` or an untyped value, because
  Prisma treats that as "no filter" and returns the first row.
  It now also fails a `findFirst` whose filter is a variable it cannot
  read (unless the variable's type has only required keys) and any
  `$transaction` called with an array.
- Credential encryption key rotation for the VPS stack. Each stored
  credential now records which key encrypted it, the portal reads with
  both the current key and `CREDENTIAL_ENCRYPTION_KEY_PREVIOUS` during
  a rotation, and `credential-rekey.main.js` re-encrypts stored
  credentials one at a time (dry run by default, `--apply` to write,
  safe to stop and run again). See `docs/operations/secret-rotation.md`.
  Keys must be plain base64 that decodes to 32 bytes; stray characters
  that 1.7 skipped are now rejected. Rolling back to an older release
  loses credentials saved since the upgrade; see `docs/UPGRADING.md`.
- A monthly release schedule: a new version on the second Tuesday of
  each month at 9:00 AM Pacific, starting 2027-01-12, with patch
  releases in between only for security, data loss or blocking bugs.
  See docs/VERSIONING.md.
- **Admin -> Geocoding** sets up address search with no server
  configuration: pick regions from Geofabrik's list, choose Census
  address ranges and OpenAddresses, and portal-worker downloads the
  data, builds an open-geocode index and serves it. Shows progress, a
  build log and a test box, and can rebuild monthly or quarterly.
  Address search, What's Here, the field app and spreadsheet import
  switch to it once it answers; until then they keep using Nominatim.
  The portal-api image now includes open-geocode 1.0.0. A locked
  portal (PORTAL_LOCK_ADMIN_TIER) is set up with `GEOCODER_REGIONS`.
  OpenAddresses can be connected without leaving the page: sign in to
  an existing account or create one (OpenAddresses emails a
  confirmation link), and the portal creates and stores the token. The
  password is not stored. Regions can also be picked on a map,
  starting at the continents and opening down to states and
  provinces. (#833)
- Address search completes as you type when the portal uses
  open-geocode: "223 Merch" finds 223 Merchants Walk, and a partly
  typed place name finds the place. Map search, What's Here and the
  field app all get it. Nominatim searches are unchanged. (#833)
- Address search and spreadsheet address import can use a
  self-hosted [open-geocode](https://github.com/open-geocode-rs/open-geocode)
  server. Set `OPEN_GEOCODE_URL`. A whole state serves from one file of
  tens of MB in under 1 GB of RAM, instead of a Nominatim database.
  Spreadsheet import then takes up to 10,000 address rows (200 with
  Nominatim), skips matches that only find the town or postcode, and
  adds a `geocode_accuracy` column (rooftop, interpolated, street,
  centroid). Map search shows each match's precision. Setup in
  infra/OPEN-GEOCODE.md. (#833)
- **Use in ArcGIS Pro** on a data layer's page copies its FeatureServer
  URL and shows the three steps to add it in Pro. New help pages: Edit
  in ArcGIS Pro, and Edit in QGIS with ArcGIS REST (browser sign-in or
  an API key).
- Field app: features are placed with a pin in the middle of the map,
  as in ArcGIS Field Maps. The form opens straight away for a point, a
  line or a polygon, over half of the map. A new point is **Not set**
  until **Add point** puts it at the pin; the button then reads
  **Update point**. A line or polygon starts with no vertex, and its
  form's **Shape** bar shows the vertex count with the line's length or
  the polygon's area, and has **Add vertex**, **Update vertex** (the
  last vertex to the pin) and **Undo**. The pin follows GPS after the
  map's **Locate** button (the fix itself is used) and stays where the
  map is moved by hand. With a form open, Locate is the only button on the map. The
  armed template footer (**Add at GPS** / **Add at center**, **Vertex
  at GPS** / **Vertex at center**, **Finish**) is gone.
- Field app: snapping. The pin snaps to the nearest vertex or edge of
  a feature already on the map; **Snap to features** in the **⋮** menu
  turns it off, kept per device.
- Field app: the **Add feature** list draws each type with the same
  symbol as the **Layers** list (a dot, a stripe or a square) instead
  of a square for every type.
- ArcGIS Pro can sign in to GratisGIS and edit data layers: add, move,
  reshape and delete features and change attributes, saved through the
  same permission and validation checks as the portal, in one
  transaction across the layers of a save. Sign in with your GratisGIS
  username and password. Accounts that use Google or Microsoft sign-in
  or a two-step code use a personal API key as the password instead; a
  read-only key can only view. QGIS can edit too, with the key sent as
  an API header. Keycloak gains an `esri-desktop` client. deploy.sh
  adds it to existing realms, and NAS installs add it on their next
  start: nas-init now creates any missing client from the realm
  template, without changing existing ones.
- ArcGIS Pro and QGIS can add a data layer as a feature layer. Each
  data layer item is an Esri FeatureServer at
  `/api/geoservices/rest/services/<name>/FeatureServer`, with search,
  filters, paging, statistics and reprojection. Public layers open with
  no sign-in. Migration `featureserver_layer` keeps each
  sublayer's layer number fixed.
- Groundwork for editing in ArcGIS Pro: every data layer feature now gets
  a permanent whole-number ObjectID, which Pro needs to name a feature.
  Migration `feature_oid` adds two tables and a trigger. Features from
  before it are numbered in the background, ten minutes at a time, so
  the upgrade itself stays fast.
- The one-command installer checks the server first and says in plain
  words what to fix (memory, disk, web ports, internet access, Docker),
  stopping before it changes anything. It offers to install Docker and
  the basic tools when they are missing, the setup explains which DNS
  records to add and can wait for them, and the install ends by waiting
  for the portal to answer over HTTPS, with the doctor's findings if it
  does not. `install.sh --check` only checks.
- Opt-in continuous database backups for the VPS stack: an overlay
  (`infra/docker-compose.pitr.yml`) that sends every WAL file, encrypted,
  to an S3-compatible bucket with pgBackRest, plus setup, status and
  restore scripts. Restores the portal and Keycloak databases to any
  minute in the last 14 days. Off unless `infra/.env.pitr` exists. See
  `docs/cloud/backup-design.md`. The Postgres image now includes
  pgBackRest, so the next update restarts the database once.
- **Off-site backups.** Each backup can be copied to an S3-compatible
  bucket at another provider (Backblaze B2, Cloudflare R2, AWS S3,
  Hetzner Object Storage and others), encrypted on the server to the
  admin's X25519 public key. The portal holds only the public key and
  cannot read its own copies; the admin makes the key pair and keeps the
  passphrase-sealed private key with `infra/recovery/offsite-key.mjs`,
  which also decrypts a copy with nothing but Node.js. Every key is
  shown with its fingerprint, recorded on each run, and can be checked
  on the page. Uploads stream in parts, are checked by size and
  checksum, run one at a time per install, and keep the newest good
  copy whatever the retention. Each portal claims its own folder in the
  bucket. One upload may take at most "Longest upload" (20 hours by
  default, 1 to 72, `BACKUP_OFFSITE_MAX_UPLOAD_HOURS`). Each upload,
  finished or stopped for time, records the speed the provider
  confirmed; a copy found already complete records none. Once a speed
  is measured (the slowest of the last three), a backup whose estimated
  upload time is longer than the limit is not sent and its off-site
  copy fails with a message that says so. Any other backup, and every
  backup before a speed is measured, is tried and stopped when the
  time runs out. These two failures send one notice until a good copy
  or a changed limit. The page shows the limit and the measured speed
  ("not measured yet" before one), with the newest backup's estimated
  upload time once there is a speed. A
  backup that finishes while another upload runs is marked as skipped,
  with "Upload again". Uploading a backup again reuses an earlier
  upload that is complete, signed and encrypted to the current public
  key, and otherwise uploads under a new name, so an object a signed
  record may describe is never replaced. A failed copy, or no good copy
  for a set number of days, raises a notice. Set it on Admin,
  Backup (operator admins) or with `BACKUP_OFFSITE_*` variables, which
  are checked the same way. Plain http endpoints need
  `BACKUP_OFFSITE_ALLOW_HTTP` and this server's loopback address needs
  `BACKUP_OFFSITE_ALLOW_LOCAL_ENDPOINT`, each with a warning on every
  run; link-local and cloud metadata addresses are always refused, on
  every connection. Every
  request to the bucket has time limits and each upload an overall one,
  so a provider that stops answering ends the upload as failed. The
  folder can never be the whole bucket, its name uses the same letters,
  digits, `.`, `_`, `-` and `/` on the page, in the environment and in
  the restore tool, and the environment's secret
  goes only with the environment's endpoint. Changing the public key
  notifies the operator admins and is shown on the page with who changed
  it and when. Copies dated in the future are kept, reported, and never
  treated as the newest. A restore inside the portal keeps the live
  off-site settings.
- **Signed off-site copies.** Each off-site copy is signed with
  Ed25519 by a signing key the server makes for itself and stores
  under `CREDENTIAL_ENCRYPTION_KEY`. The signature covers a short
  manifest: the copy's name, folder, install id, exact size, SHA-256 of
  the encrypted bytes, encryption key fingerprint and time. The page shows the verify key
  (`ggver1:...`) with its fingerprint, a "Check my verify key" step and
  a "Make a new signing key" action (operator admins, audited, with a
  notice). `offsite-key.mjs trust` adds verify keys to the key file
  (written to a new file, same passphrase), `verify` checks a copy, and
  `decrypt --sidecar` checks before it decrypts. The restore checks the
  signature against the key file before it downloads or changes
  anything, and checks the copy's size and SHA-256 against the signed
  record before decrypting. With no verified copy it offers, in order,
  one signed for another portal install (checked against its signed
  record), one naming a verify key the file does not hold (shown as an
  unchecked claim), then an unsigned one, each used only with its own
  option (`--allow-foreign-install`, `--allow-untrusted-signer`,
  `--allow-unsigned-copy`) or its own typed word, and says which kind it
  is and what was and was not checked.
  Retention reads every copy's record before it deletes anything and
  stops, deleting nothing, if one cannot be read. It never counts a
  badly signed copy as the newest good one; it keeps it and sends one
  summary notice per pass, reading at most 100 such copies per pass.
  When the stored signing key can no longer be opened, the page says
  so, and the next upload (never a page load or a check) makes a new
  one and keeps the old verify key as an earlier key, so copies it
  signed still count; only a stored key that opens to another key than
  its verify key loses that trust. The notice says whether the server
  or an admin made the change. A restored server makes a new signing
  key and keeps the verify key that checked the restored copy as an
  earlier key, and the backup's own verify keys too when that was the
  backup's key.
  New routes: `POST /api/admin/backup/offsite/signing-key` and
  `POST /api/admin/backup/offsite/check-verify-key`, both operator only.
- The help page and `docs/operations/offsite-backup-format.md` say
  plainly what signing protects (a leak of the bucket keys) and what it
  does not (a server that is taken over, deleted copies, an older
  genuine copy put back), and how to protect a bucket: a key used only
  by the portal, versioning or object lock, and restoring a copy from
  before an incident.
- **Test latest backup** on Admin, Backup restores the newest
  backup's database into a scratch database, counts the main tables
  and drops it, with a free-space check (or a size confirmation) first
  and a reminder when no test passed in 30 days. One test runs at a
  time.
- `infra/restore-from-offsite.sh` brings a portal back on a new server
  from the bucket, the key file and its passphrase. It shows the copy
  it will use (name, date, size, key fingerprint) and what it will
  replace, asks for the database name before anything changes, refuses
  a database in use without `--replace-existing`, and saves the current
  database first, checking the saved file reads back. The restored
  server gets a new off-site install id; "Take over this folder" on
  Admin, Backup makes it the folder's owner when it replaces the old
  server. `infra/recovery/restore.sh` now leaves the restored portal's
  off-site copies off the same way, with a new install id and no
  signing key from the bundle. `install.sh --check` says whether
  off-site backups are set up.
- The public catalog feeds (OGC API Records, Features collections and
  Styles, STAC, CSW) take `?org=<slug>` like `catalog.json` does: the
  answer lists that organization's public items only, and the links in
  it keep the parameter. Without it the feeds answer as before.
- Save as for maps: make your own copy of any map you can open, from
  the map builder or the map's page, with unsaved changes and,
  optionally, its markup. The copy starts private. `POST
  /api/items/:id/copy` does the same over the API (#797).
- Aggregates can measure shapes: `?agg=area` and `?agg=length` give
  ground area in square meters and length in meters. With `?area=<id>` from the new
  `POST /api/areas-of-interest`, only features touching that area
  count and the measures cover just the part inside it. This is the
  server half of What's Here (#796).
- What's Here in the map viewer: pick an area by drawing, tapping a
  point, searching an address or picking shapes such as parcels, add a
  distance, and see what every visible layer has inside it: counts,
  acres or length inside the area, share of the area, and a breakdown
  by any category. Units follow the profile's metric or imperial
  setting and each user's last choice. Exports a spreadsheet. Also an
  app widget, where authors can set the starting units (#796).
- What's Here makes a PDF report: the facts, a map of the area, a summary
  table, any breakdowns, and the shapes picked. Layers with nothing in
  the area go on one line. The server reads every layer again under the
  viewer's own access, so the report never shows more than they can
  see. `POST /api/whats-here/report` (#796).
- What's Here share links: Link copies an address that opens the same map
  with the same area, distance and breakdowns, in the map viewer or an
  app. The area travels in the link itself, so it never expires (#796).
- What's Here can check an uploaded shape: GeoJSON, KML, KMZ, a zipped
  shapefile or a GeoPackage, up to 2,000 shapes (#796).
- What's Here downloads the area it checked as GeoJSON, distance included,
  to keep, open in desktop GIS or upload again later (#796).
- What's Here saves the checked area to the map's markup, with its size
  shown in the middle (#796).
- What's Here adds up number fields: tick any number fields on a layer to
  see their totals for the features in the area, in the panel, the
  spreadsheet, the PDF and share links (#796).
- Migration `area_of_interest`: a new, empty table. Nothing to do on
  upgrade.
- Storage usage: the server keeps a running total of the bytes each
  organization stores in object storage (thumbnails, files, tile
  layers, point clouds, attachments, map icons, offline packages) and
  an estimate of its feature data (live feature count times average
  feature size; edit history and indexes are not counted). An org
  admin reads it at `GET /api/admin/storage-usage`. A daily job checks
  the totals against the bucket and repairs them; it never deletes
  anything. Image data cached for the outline tool counts
  against the organization that owns the imagery and is kept to 128
  map areas per imagery layer, least recently used removed first.
- Upgrade note for storage usage: on a standard install nothing changes
  for existing files and there is nothing to do. On the first start
  after upgrading, the server fills the usage totals for files stored
  before this release. It starts at once on the replica that runs
  scheduled jobs, logs when it starts and when it ends, runs while the
  portal serves, and after a failure resumes where it stopped; on a
  large bucket it can take a while. `node
  dist/storage/storage-usage-backfill.main.js --apply` does the same
  work by hand (dry run without `--apply`) and can be run right after
  migrating.
  `gratisgis_storage_usage_first_fill_pending` is 1 until the first
  fill has finished. Files with no known owner are never deleted; the
  daily check logs a warning with their count.
- Migration `storage_usage_ledger`: three new, empty tables. Nothing to
  do on upgrade.
- Migration `storage_usage_read_and_errors`: two nullable columns and
  one index on the new storage tables. Nothing to do on upgrade.

### Changed

- The built-in Satellite basemap is now named "Satellite (US only)" and says so in its description, since it is USGS imagery. Its id is unchanged, so saved maps keep using it, and organizations that already renamed it keep their name.
- The organization archive uses less memory on large layers. Writing a layer file no longer sorts the whole layer, and the file writer and reader are held to 256 MB of working memory and two threads (they were 512 MB and every core). On a 5 million point layer, writing the layer file peaked at about 650 MB of resident memory instead of about 1,150 MB. The layer file is now in the order the features were read, not sorted by id.

- New uploads are stored under a key that names their organization
  (`<kind>/o/<orgId>/<id>`). Existing files keep their keys and stay
  readable; nothing is moved.

- Internal: every `findUnique` lookup in the API is now `findFirst`
  and the three array-form transactions use the callback form. Results
  are the same.

### Security

- Updated cross-spawn and glob past published advisories, in the build tooling and dependencies (#1008).
- Every storage read, write, delete and signed upload URL now checks
  that the object belongs to the organization of the item that
  authorised it. A key, id or crafted path that names an object of
  another organization answers 404.
- Analysis jobs (hillshade, contours, mosaics, point cloud merges, the
  outline tool and the others) refuse a source file whose key names an
  organization other than that of the item the job runs on.
- An anonymous unpaged feature read (`/api/public/items/:id/layers/:layer/features`
  or `/geojson` with no `limit` or `cursor`) now stops at 64 MiB or 60
  seconds. Under the limit nothing changes. Over it, the request is
  refused with a 400 if the first batch is already too big, and
  otherwise the connection is cut, so the client sees a failed
  transfer rather than a 200 that does not parse. Paged reads and the
  csv and geoparquet exports are not affected. Operators can change
  the public limits with `GRATIS_PUBLIC_FEATURE_QUERY_MAX_BYTES` and
  `GRATIS_PUBLIC_FEATURE_QUERY_MAX_MS` (`0` lifts one), and bound
  signed-in unpaged reads, which are otherwise unlimited, with
  `GRATIS_FEATURE_QUERY_MAX_BYTES` and `GRATIS_FEATURE_QUERY_MAX_MS`.
  The signed-in settings can tighten the anonymous limit but never
  loosen it. The time limit is a timer, so it also stops a client that
  stops reading and a query that never returns. A read that fails
  after it has started now also cuts the connection instead of ending
  a truncated 200.
  `GRATIS_FEATURE_QUERY_PAGE=required` now also applies to the public
  routes, which kept streaming whole layers.
- The offline recovery bundle reader (`infra/field-bundle/read-recovery.mjs`)
  now treats a bundle as untrusted. It refuses compression methods
  other than store and deflate, encrypted and ZIP64 entries, payloads
  whose CRC-32 or size does not match the zip directory, entries over
  64 MiB or bundles over 1 GiB uncompressed (zip bombs are stopped at
  the declared size), duplicate names, and entry or manifest paths
  that could climb out of a folder (`..`, a leading `/`, a drive
  letter, `\`, NUL). Bundles written by the field app read as before.
- ArcGIS Pro and QGIS sign-in tokens are signed with a secret of their
  own, `GRATIS_SIGNING_SECRET`, instead of a key made from the storage
  (MinIO) password, which other services also hold. Nothing to do by
  hand: `deploy.sh` adds it to an existing install on its next run, and
  a NAS adds it on its next start with the current compose file (NAS
  compose revision 4). An image-only update keeps working on the old
  key and logs a warning. ArcGIS Pro and QGIS ask to sign in again
  once. In production the API now refuses to start when the secret it
  would sign with is empty or a well-known placeholder such as
  `changeme`. (#844)
- A public What's Here PDF can no longer keep signed-in report users
  waiting: renders asked for without signing in get one Chromium slot
  of their own, with shorter time limits. (#841)
- A layer's boundary clip on
  the item GeoJSON read now follows the same rule as the feature
  routes, and a map's or editor's stored extent only draws on layers
  from its own organization or public ones.
- An id that belongs to another organization now answers 404, the same
  as an id that does not exist, on analysis and import jobs, form
  submissions, map presence, the anonymous markup setting, admin user
  changes and PostGIS Live service reads. Inside one organization a
  missing permission still answers 403. A private attachment or file
  link answers 404 to a caller who cannot read it.
- Saving any item refuses a newly added reference to an item the author
  cannot read: map layers, basemaps, boundaries, geocoders and terrain,
  app and widget maps, folder contents, data collection maps and forms,
  report template layers, elevation preferences, geocoder source
  layers, derived layer inputs, tool targets and print template maps.
  A missing id gets the same answer. References already stored keep
  saving after their item is unshared, and reads through them are still
  checked for each reader. A web map import leaves such layers out with
  a warning.
- Map Save as no longer fails when the map refers to items the person
  saving cannot open: the copy leaves those references out and the
  answer lists their ids (`omittedItemIds`, `warnings`).
- A map layer's elevation hint (`source.preferredElevationItemId`,
  copied from its tile or point cloud item) never blocks a save: a new
  hint the author cannot read is left out of the saved layer.
- Creating an app from a saved app template no longer fails when the
  template names items the person cannot open: the app is made without
  them and the answer lists their ids. The new-item wizard sends the
  template id (`fromTemplateId` on `POST /api/items`) and shows the list.
- A derived layer whose source was unshared from its author can still
  be edited and saved; the save answers without the extent or cached
  values taken from that source, and reads stay empty for the author.
- The housekeeping extent recompute uses the same rule as the
  background refresh: a map's extent draws on layers from its own
  organization or public ones.
- A script run, an offline package file and an admin user lookup now
  answer an id the caller cannot see exactly like an id that does not
  exist. An offline package file checks the map before the package.
- Each server-side print renders in a browser context of its own, so
  two prints never share cookies, storage or cached responses.
- Outbound fetches also refuse 192.0.0.0/24, site-local fec0::/10, and
  IPv6 addresses that carry a private IPv4 address (NAT64 64:ff9b::/96
  and the old ::a.b.c.d form).
- Print templates are checked when they are saved: an unknown paper
  size or orientation, or a margin that is not a number of inches zero
  or more, is refused with a 400 that says what is allowed. Printing
  from an older template with an unknown paper size answers the same
  400, and an unknown orientation still prints portrait. The
  designer's margin field keeps to zero to a quarter of the sheet's
  shorter side.
### Fixed

- A form question that shows or requires itself based on a hidden question no longer reads that question's old answer (#1004). The answers of hidden questions are left out before the rules run, in the web form and everywhere else the form engine is used. The form engine version is now 3.
- Custom apps opened in Portuguese, Spanish, French or German no longer show English from GratisGIS itself. The remaining hard-coded sentences in the app runtime (empty states, save messages, the recipe panel, drawers, menus and screen reader labels) now use the language catalogs, and about 190 runtime texts that were still English copies in the four other languages are translated. A test now fails when a runtime text is left identical to English in another language.
- Putting the stored files back from an off-site copy (`offsite-cli.js
  put-objects`) now unpacks only the stored files, not the database dump
  in the same archive, so it needs far less disk.
- Deleting a feature attachment no longer answers 404 after the row was
  already deleted, when the stored file's key names another organization.
  The file is left in storage and a warning is logged.
- The limit of open import uploads per person, and the open uploads
  counted in the free disk space check, work on MinIO and Silo. Those
  stores list no open uploads for a folder prefix, so the count was
  always zero.
- Charts, indicators and the filter widget in custom apps no longer
  show English from GratisGIS itself when the app runs in another
  language: the "(no value)" and "All" categories, chart titles such
  as "Sum of x by y", the "current map view" note, and the area
  buttons in the tool panel. Portuguese, Spanish, French and German
  text is added for these and for the rest of the chart widget. A new
  test stops fresh hard-coded text from being added to the runtime
  files. (#861)
- What's Here, the measure tool, the elevation and visibility tools,
  the map's area scale and new print scale bars open in metric unless
  the user's locale is en-US (or another imperial region such as
  Liberia or Myanmar), instead of always in feet and miles. A choice
  the user saved still wins. (#859)
- What's Here shows the size of the area as a readable figure for the
  user's language and unit family, such as `1,84 km²` in Portuguese or
  `0.71 mi²` in US English, instead of `1840880.8 m²`. The unit steps
  up with the size, the PDF report shows the same value, and hovering
  the figure shows the exact square metres. (#860)
- The What's Here widget in the app builder lets the author choose the
  totals ahead of time: which layers show, which number fields each
  layer adds up when the panel opens, a label and number format for each
  total (such as R$ or m²), and the default "Detail by" field. Visitors
  see those totals right away, and an option decides whether they can
  change them. The panel, the PDF and the spreadsheet show the same
  labels and formats. (#858)
- What's Here now asks for every layer's numbers in one request when you
  pick an area, instead of one request per layer. On a map with dozens of
  layers this keeps signed-out visitors under the public rate limit, so
  the panel no longer shows "too many requests" on the later layers. A
  layer you cannot read still shows its own message and the rest load.
- The What's Here spreadsheet now has the same readable area figure as
  the panel and the PDF, plus the exact square metres, as two columns
  on every row. The header stays on the first line so the file loads
  cleanly into other tools. The shared link shows the same figure. (#860)
- What's Here can report a number field's average, minimum or maximum
  next to its total. The app author picks which figures each field
  shows, and can weight an average by another field (price weighted by
  units). An average skips features with no value and says how many had
  one, such as "14 of 16". The panel, PDF and spreadsheet show the same
  figures, and the panel and PDF say that a feature only partly inside
  the area counts with its full value. (#853)
- What's Here can count only the part of each polygon inside the area.
  The author (or, in the portal map, the viewer) picks "Only the part
  inside" for a polygon layer and marks which number fields are
  amounts, such as people, acres or dollars, which are scaled by the
  share of each polygon inside the area. Rates, densities and
  percentages are never scaled, and their averages are weighted by the
  area inside. The panel, PDF and spreadsheet say which method was used
  and what share of the layer lies inside, and the report states that
  the amount is assumed to be spread evenly across each polygon.
  Points and lines are unchanged. (#862)
- The Build page now says up front when AI build is turned off, instead
  of showing an enabled button that fails with a 403 after you type a
  description. The text box and buttons are disabled and a notice
  explains it. Admins also see why (the `PORTAL_AI_DISABLE_BUILD` flag,
  or the public-testing default) and how to turn it on. Ask a layer
  stays usable. (#875)
- Admin, AI assistant lists each AI feature as on or off, with the
  reason: no provider, the build flag, the public-testing default, or
  the daily limit. (#875)
- When an AI provider refuses a call, the server log now records its
  error type and message (never the key), and admins see the provider's
  status and message in the page, so a rejected setting is visible
  without reading logs. (#875)
- Editing a boundary or a drawn shape no longer grabs a vertex when you
  press well away from it. The vertex pick-up radius drops from 40
  pixels to 12 for a mouse, and is 24 for a finger or stylus so
  vertices stay easy to hold on a tablet. Dragging the polygon body
  moves the whole shape again. (#867)
- pg_partman's background worker, which fails on every run on Postgres
  17.12 (#758), is no longer loaded. portal-api now runs the same
  maintenance once an hour (on the leader replica only), so new
  observation partitions are still created ahead of the data. The
  existing runway check and `infra/doctor.sh` still report when it
  falls behind. After updating, restart the postgres container so it
  starts without the worker; until then the worker's harmless error
  keeps appearing in the log.
- The app designer names layers by their title instead of an internal
  key such as `lyr_jg79qfks`, in the Layers panel and in every widget's
  layer list. A name the author typed still wins. (#838)
- Save as template works for an app that still refers to an item that
  was deleted or is no longer shared with you. Those references are left
  out of the template and the designer says how many; before, the whole
  save failed with "Referenced item ... was not found". (#839)
- Report template and What's Here PDFs whose name has Cyrillic,
  Chinese, Japanese or other non-Latin letters download again. They
  answered an error. (#842)
- The first time ArcGIS Pro or QGIS opens a layer made before ObjectIDs
  existed, its features are numbered once, however many requests ask at
  the same time, and once across API replicas. A request waits at most
  15 seconds. A very large layer answers "This layer is being prepared
  for ArcGIS clients. Try again in a minute." while numbering finishes
  in the background. (#843)
- Field app and maps: a table sublayer (a related table such as
  inspections) asked for a TileJSON it does not have, and the 404 was
  asked again every 15 seconds. The field app no longer hands table
  sublayers to the map, and a 404 TileJSON is taken as the default zoom
  range instead of a failure to retry.
- Printing recovers on its own after prints that could not start,
  instead of answering "busy" until the API restarts.
- A search index build whose end could not be recorded no longer
  stays "running" until the worker restarts: after six hours it is
  marked failed and a new build can be queued.
- The What's Here PDF covered only the first 30 layers of a map and left
  the rest out without saying so. It now covers up to 200 (#796).
- A crafted organization archive with a damaged ZIP64 block now fails with the normal "zip directory is damaged" message instead of a raw range error, and can no longer have a size read from the next entry's bytes.
- A check on pull requests that migration folder names are real, unique timestamps and that a new migration sorts after every migration already on `main`, so a fresh install runs them in the order production did.
- An app built on a map now draws exactly the map's layers. A layer removed
  from the map no longer stays on the app's map. The app's Layers list
  still feeds charts and tables, and marks any layer that is not on the
  map (#797).
- Saving a notification preference, or an organization's default for
  a notification, no longer fails with a server error. A migration
  changes `notification_type_default.type` and `.channel` to the enum
  types the API reads them as.
- Panning a busy map no longer runs into "Too Many Requests" (#868).
  Map tile routes (vector tiles, tile layers and their range reads,
  the elevation mosaic and the public and OGC tile routes) now each
  allow 4000 requests a minute per address, set in one place, while
  every other API route keeps 300. A tile the server still refuses is
  asked for again a few seconds later, only that tile, instead of
  staying blank. A plain "Too Many Requests" now reads "Too many
  requests. Try again in N seconds."; the specific reasons the server
  gives for other 429s (AI quota, imports running, script runs) are
  shown as before.

## [1.7.0] - 2026-11-23

Minor release: a full expression language with data access, Field
Maps and users-and-groups import from ArcGIS Online, external GNSS
receivers in the field app, and report templates.

### Added

- **Expressions that work like Arcade.** Dates (`date_add`,
  `date_diff`, `format_date`, `today()`), lists and `IN`, `BETWEEN`,
  `LIKE`, `CASE`, and text, math and geometry functions. Expressions
  can read other data: `related()`, `layer()`, `filter()`, `count()`,
  `nearest()` and `within_distance()`, under the viewer's own access.
  A **Convert from Arcade** button translates common Arcade. Map layers
  get an **Expressions** tab for fields that labels and popups use,
  and the field app works them out offline. Layers an expression reads
  show under the item's dependencies and travel with sharing.
- Organization time zone (Admin, Branding) for `today()` and dates in
  expressions.
- **Field Maps import.** A web map set up for Field Maps also becomes a
  data collection, with a form for each layer's Field Maps form
  (groups, labels, controls, and show, required, editable and
  calculated rules converted from Arcade where they fit) and an offline
  area for each offline map area. Arcade labels and popups in imported
  web maps are converted too.
- **Users and groups import** from ArcGIS Online (optional, needs an
  ArcGIS administrator). Accounts with mapped roles, groups with their
  members, and imported items shared with the same groups. Existing
  users and groups are matched, not duplicated.
- **External GNSS receivers** in the field app: connect a Bluetooth or
  USB receiver in Chrome (Android and desktop) from the More menu. The
  status strip shows fix type, satellites and accuracy, and new points
  fill fix type, satellites, DOP, correction age, base station and
  error columns, including Field Maps' `esrignss_*` names.
- **Report templates.** A new item that fills a Markdown template with
  `{{field}}`, `{{= expression }}` and `{{photos}}` placeholders once
  per feature or form submission and downloads a PDF (up to 100 at a
  time). Uses the print service's Chromium (`CHROMIUM_WS_ENDPOINTS`).

- The map builder's Measure tool shows a length on each side and the
  area in the middle of the shape, with a switch for each. A finished
  measurement stays selected, so it can be dragged, reshaped and
  given new corners, and the numbers follow. **Set area** scales an
  area to an exact size, and **Save to markup** keeps a measurement
  with its labels. Markup sets gain **Lengths** and **Areas**
  switches that label every line and shape in the set. Labels are
  worked out from the geometry, so they stay right after an edit.
- An hourly check that pg_partman keeps partitions ahead of the data.
  The API logs an error when rows have landed in a default partition
  and a warning when an active partition set is under one interval
  from its last partition, with the command that fixes each.
  `infra/doctor.sh` runs the same check. pg_partman's background worker
  errors on every run on Postgres 17.12 (upstream bug), and this makes
  sure nothing goes wrong quietly while that is open (#758).
- AI caps and lock for public installs. Daily call limits per
  organization and per user, plus a per-minute limit per user, apply
  before every model call and answer 429 `ai_quota_exceeded` when
  reached. With public-testing hardening on (`PORTAL_LOCK_ADMIN_TIER`),
  Admin, AI settings cannot be changed or cleared and AI build is off
  unless `PORTAL_LOCK_AI_CONFIG` or `PORTAL_AI_DISABLE_BUILD` says
  otherwise. `PORTAL_AI_BOOTSTRAP_*` can re-apply a provider key from
  the host environment on every API start, so a database reset does not
  lose it. All of this is off unless configured.

### Changed

- `area()` in expressions measures on the WGS84 ellipsoid, like
  `ST_Area(geography)`. Results differ from 1.6 by about 0.25%.
- ArcGIS Online import: a hosted layer that allowed editing keeps
  editing on as a data layer, and imported web map layers stay
  editable unless the web map turned editing off. Who can edit still
  follows sharing. Before, every imported layer had editing off.
- The item page shows Sharing above Depends on.
- The open-source project section on the home page (what GratisGIS is
  and is not) is off by default, in the published images and in
  `docker-compose.prod.yml`. On your own portal it read as the
  project's sales copy. Set `PROJECT_LANDING=1` to turn it back on.

- NAS stack: on the first start, the status page asks you to choose
  the admin password, so you no longer copy one out of the bootstrap
  log. The chosen password stays in memory and is set in Keycloak once
  sign-in is running; it is never written to disk. Public installs and
  `GRATIS_UNATTENDED=1` keep the old log password.

- NAS stack: the web address shows a status page from the first
  minute: setting up, updating the database, starting, or the error
  when a start fails, in plain words with details to copy. When the
  stack cannot detect the NAS address, the page asks for it with one
  click instead of asking you to edit the compose file. Caddy no
  longer waits for the rest of the stack, and services that wait on
  the first start or a long database update keep waiting instead of
  being left in "Created". Paste the new `docker-compose.nas.yml` to
  get it; older pasted files keep working as before.

- The help is published on the project website at
  gratisgis.org/help. Help pages on a portal name that copy as their
  canonical URL, and the public demo (`NEXT_PUBLIC_PUBLIC_TESTING=1`)
  now asks search engines not to index any of its pages.

- A public test instance (`PUBLIC_TESTING=1`) asks search engines not
  to index its home page and leaves it out of the sitemap, so the
  project demo stops competing with gratisgis.org for the project's
  name. Its help pages stay indexable. Other installs are unchanged.
- The field app has its own look, tuned for reading outdoors: the
  phone's system font, a larger type scale (17 px body text), neutral
  greys with pure black behind dark mode, and one saturated teal for
  everything tappable, including the header and map control icons.
  Sheet titles are large and bold, the GPS accuracy strip is a neutral
  band with coloured text, and switches are full size. The /field
  deployment list drops the portal's search bar and sidebar for a
  large title, a portal button at the top left, and full-width rows
  with the deployment's thumbnail. The rest of the portal is unchanged
  (#768).
- Layers, Locate and the + collect button in the field app sit in one
  stack in the bottom corner, in reach of the thumb holding the phone.
  The + button is the saturated brand teal with a white ring, so it
  stands out on green basemaps. The map scale and attribution move to
  the other bottom corner, and Search takes the top left. A new
  setting in the field app's More menu mirrors all of it for
  left-handed use, saved per device (#772).
- The field app is easier to read outdoors and to use with one hand.
  Text across the field screens is one size larger, the queued-edit
  and rejected-edit chips are bigger and bolder, and the GPS accuracy
  strip is easier to read. Submit on the collect form is now a
  full-width button at the bottom of the sheet, within reach of the
  thumb holding the phone, and the button that cancels a collect is a
  full-size tap target (#768).
- The sample "Road and trail issue report" form asks whether a
  vehicle or hiker can get through, and its description hint asks for
  a photo. Installs that already loaded sample data, including the
  public demo's golden snapshot, keep their copy.
- AI screens stay out of the way until an AI provider is connected.
  The sidebar Build entry and the item page's AI draft panel are hidden
  while no provider is set, and opening the Build address directly
  shows a short notice (with a link to Admin, AI assistant for org
  admins). Saving or clearing the provider updates the sidebar without
  a reload.
- Admin pages share one column with the breadcrumb, so every page
  starts at the same left edge. The old "Back to portal" links and
  "Admin" labels on each page are gone; the breadcrumb replaces them.
- `GRATIS_OPERATOR_ORG_ID=none` makes nobody the operator, with no
  warning in the log. For installs whose admin login is shared.
- Admin is now one sidebar entry that opens an admin home: every admin
  page as a card in four groups (People and access, Your portal, Data,
  System), with a search box and the setup checklist on top. Each
  admin page shows a breadcrumb back to it. Pages that only the
  operator organization can use (Sign-in, Feedback inbox, System
  health, Backup) are hidden from other admins, and `/users/me` now
  says whether an admin is an operator. Several pages have clearer
  names: Sharing review (Permissions), Imports and analyses (Jobs),
  Cleanup suggestions (Housekeeping), ArcGIS Online import and export
  (Migrations), System health (Operations), Email delivery
  (Notifications) and Support bundle (Diagnostics).
- The Postgres image moves from `postgis/postgis:17-3.5` (Debian
  bullseye, end of life, no OS security updates) to `17-3.6` (Debian
  trixie). Postgres stays on 17 and the data volume opens as it is.
  On first start the API rebuilds text indexes whose sort order may
  have changed with the newer C library, and upgrades PostGIS to 3.6.
  Take a backup before upgrading. See docs/UPGRADING.md (#748).
- Map point icons regenerated from the installed lucide-react. 85
  shapes had changed upstream (for example the rounded star), so map
  symbols now match the same icons elsewhere in the app.

### Fixed

- After the Postgres image moved to Debian trixie, portal-api could
  refuse to start on every try ("portal-api is unhealthy"): rebuilding
  the database's indexes ran into the app role's 30 s statement
  timeout on larger databases and was cancelled (#766). The rebuild
  now runs with no time limit, like the migrate step. Nothing was lost:
  update and start again, and the rebuild finishes on its own.

- The first-run welcome panel (make a map, upload data, load sample
  data) never showed on a new portal: the first admin owns the
  basemaps and templates every org starts with, so "My items" was
  never empty. It now shows above the list while every item there is
  one of those defaults. Item list rows now include `seedKind`.
- A signed-in user with no public items on the home page was told to
  sign in. It now points to My items.

- Imagery and elevation layers stored as a single file (COG) draw on
  the map again. The page security policy was blocking the workers
  that decode them, so the layer stayed blank.
- The "Your session expired" bar sits below the iPhone status bar in
  the installed app, so its Sign in button can be tapped, and the
  button is full size.
- The field app no longer asks for a location twice. When a layer's
  bound form has a location question, the field app hides it and takes
  the point from the map tap, and that answer is no longer saved as an
  attribute next to the geometry. The form still shows the question on
  its own page. A feature whose first value is an object (a location or
  a list) no longer shows "[object Object]" as its title in the field
  app (#767, #769).

- Admins outside the operator organization can use Cleanup
  suggestions again. Its Review tab failed whole on the one
  install-wide list it shows (storage by data layer); that card is now
  left out for them, as the storage card already was. Updates no
  longer offers them a backup button the API would refuse, and says
  who can take one.
- A first install with `infra/bootstrap.sh` no longer stalls on a
  restart-looping Keycloak. Under the script's `umask 077` the realm
  import directory was created at mode 700, so Keycloak (uid 1000,
  gid 0) could not enter it and `--import-realm` failed with "directory
  not found", leaving caddy, portal-web and portal-api in "Created". The
  directory now gets the same treatment as the file inside it.
- Map: closing a map or swapping its basemap while icons were still
  loading no longer throws "Cannot read properties of undefined
  (reading 'getImage')". The icon loader stops once the map has no
  style, and the next style reloads the icons as before.
- PostgreSQL + PostGIS (live) connections can use SSL. The API always
  connected unencrypted, so hosted databases that require SSL (Neon,
  Supabase, Amazon RDS) refused it, and the wizard reported "The database
  rejected that role or password." even with correct credentials. The
  wizard has an SSL setting with libpq's modes (Prefer by default, as in
  psql and QGIS), Save stores the mode that connected, and an SSL refusal
  or certificate failure now gets its own message. Connections saved
  before this keep connecting unencrypted.
- PostgreSQL + PostGIS (live) connections can be added to a map. The
  Add layer dialog refused them as "not renderable" although the map
  draws them; it now adds every geometry table of the connection, read
  fresh from the database so tables created after the connection was
  saved are included. The probe also refreshes the connection's stored
  table list, which the live read checks, so such tables draw too.
- Saving a PostGIS connection on a server without
  `CREDENTIAL_ENCRYPTION_KEY` no longer leaves an empty connection
  behind on each try: Save stops first with a message naming the
  setting, and a connection that fails after creation is removed.
- Recently deleted loads the item trash 100 at a time with Previous and
  Next, instead of every deleted item in the org at once. Select all
  and the bulk actions cover the page shown. `GET /items/trash` takes
  optional `limit` and `offset`; without them it still returns the
  whole list.
- Offline sync: when an edit's save had landed but its answer was lost,
  later queued edits of the same feature were parked as conflicts with
  that save. The web app and the Android app now move those edits onto
  the version the earlier save left, as they already did when the
  answer arrived.
- Large imports no longer stall on a NAS. The NAS stack capped the
  import worker at 1.5 GB, and a 700 MB shapefile of detailed polygons
  needed about 2.5 GB on its second batch, so the worker was killed and
  the import sat at 5,000 rows (#573). The NAS worker now defaults to
  the same 3.5 GB ceiling as the VPS stack, and `GRATIS_WORKER_MEMORY`
  and `GRATIS_WORKER_HEAP_MB` change it.
- Imports flush a batch once it reaches about 16 MB of geometry as
  well as at 5,000 rows, so files of very detailed polygons use far
  less memory per batch on every install.
- An import whose worker dies now fails within about 2 minutes,
  instead of 5, with a message that names memory as the likely cause.
  The worker beats on a timer while a job runs, so a slow batch is
  never mistaken for a dead worker.
- The import banner says "Finishing up" once every feature is read,
  instead of sitting at 100% while the rows are saved, which takes a
  few minutes on a large layer. Cancel is hidden for that step, since
  it could no longer stop the import.
- A data layer's overview map opens on its data. Layers without their
  own stored extent (every sample layer on the demo) opened on the
  whole world with the data as a dot; the preview now falls back to
  the item's extent.

### Documentation

- Help pages for moving from ArcGIS Online: sharing and roles, Field
  Maps to data collection, Arcade to expressions, and analysis tools
  compared. The terminology map's roles table now matches the three
  roles the portal has.
- The expression language reference now matches what the Filter and
  Calculate field steps accept (`==`, `~~`, `if()` and the rest). It
  used to list SQL syntax the parser refuses.
- Help links that named a page by its id (110 of them) were broken
  in the portal. They now use the page's full path.
- Every help page has a search title (`seoTitle`) and a summary short
  enough for search results.

- Help: task-shaped landing hub, collapsed sidebar, and nested Analysis / Items / Coming-from-ArcGIS groups (URLs unchanged).
- Help: real UI screenshots for getting-started, form designer, map editing (markup/comments/symbology), admin surfaces, web app detail, and analysis derived-layer recipes (Buffer, Clip, and the other guided steps).

## [1.6.1] - 2026-11-13

Patch release: the sign-in page logo, a deploy step that keeps
Keycloak's login theme current, release tagging, and a dependency
security update.

### Security

- hono and @hono/node-server, used by the MCP server, are raised past
  seven published advisories (CSRF and middleware bypasses, a form
  validation skip, an HTML injection in the css helper, a path
  bypass behind a reverse proxy, and a crash on WebSocket upgrade).

### Added

- Merging a release pull request now creates the release tag and the
  GitHub release automatically, and starts the image publish for it.

### Fixed

- The sign-in page now shows the new logo. Keycloak kept serving the
  old one after the 1.6.0 deploy: it sends theme files with a 30 day
  cache lifetime and keeps its own compressed copy on disk, which a
  restart does not clear. The logo now has a versioned file name like
  the stylesheets, so browsers and Keycloak fetch it fresh.
- `infra/deploy.sh` now restarts Keycloak, after dropping its
  compressed file cache, whenever the login theme files changed.
  Before, a deploy only refreshed Keycloak when its container was
  recreated, so theme changes waited for a manual restart.

## [1.6.0] - 2026-11-13

Decisions release. Every review finding that was held back for a
product decision is now built as decided, plus a new logo and brand
colour. Several changes refuse things that used to be allowed; each is
marked `Breaking:`. The ones on the public surface are security fixes
shipped under the security exception in docs/VERSIONING.md (the
comments list paging closes an unbounded public read). Read these
before upgrading:

- Turning "Editing enabled" off on a layer now blocks edits from
  people it is shared with and from Editor apps.
- An item's share list is shown only to its owner and org admins.
- PostGIS Live connections to the portal server's own addresses are
  refused unless listed in `POSTGIS_LIVE_ALLOW_HOSTS`.
- On the Android app, signed-out devices no longer list cached
  collections, and each person sees only their own drafts and edits.

### Added

- New setting `GRATIS_DISABLE_BACKUP_UI=1` turns off backup, restore
  and maintenance controls in the portal and the API, for installs
  with a shared admin login. The public demo sets it.
- New settings `POSTGIS_LIVE_DENY_HOSTS` and `POSTGIS_LIVE_ALLOW_HOSTS`
  for PostGIS Live connection targets.
- The map layer access matrix has an "Everyone else" column for org
  members and public viewers the map is not shared with by name.
- Admins can list sites the Embed widget may show (Admin, Security,
  "Sites apps may embed"). Only app pages allow them.
- Folders have an "A to Z / Custom" sort switch.
- "Add to map" on a data layer adds its tables too; the layer list
  shows them in a "Tables" section.
- Map comments load the newest 200 threads first, with "Load older
  threads".
- Uploading a .zip of XYZ tiles now works.

### Changed

- New GratisGIS logo (a G drawn as two contour rings around a point)
  in the portal, sign-in page, browser tab, home screen icon and
  Android app. Buttons, links and the sign-in page use the new brand
  teal.
- Printed maps include layers shared privately or with your
  organization, not only public ones.
- Bulk feature creates send the owner one summary email when more
  than 10 features are added, instead of one per feature.
- Building search indexes runs in the background.
- Derived layers load much faster on repeat views; results refresh
  when a source layer changes, and at least every 10 minutes.
- AGO imports run at most two at a time per server; later ones wait.
- Importing a form from JSON or XLSForm keeps the form's own
  notification and Responses page settings.
- Map search marks results from hidden layers "Hidden", and picking
  one turns that layer on.
- Signed-out viewers of a public app see the admin's customised theme
  when that theme is shared publicly.
- PDF file items show an inline preview.
- Android: for a layer with more than 50,000 features, taking a
  collection offline caches only the features inside its offline
  areas. The download summary names those layers.
- Android: refreshing a collection removes cached features of layers
  taken off its map.
- Breaking: turning "Editing enabled" off on a layer blocks edits from
  share holders and Editor apps, not only in the browser. Owners and
  admins can still edit.
- Breaking: an item's share list is shown only to its owner and org
  admins. On a group's page, the share level is shown only for items
  you manage.
- Breaking: PostGIS Live connections to the portal server's own
  addresses are refused. List a database on the same machine in
  `POSTGIS_LIVE_ALLOW_HOSTS` on host-network installs.
- Breaking: the comments list API returns at most 200 threads per
  request; older threads need `?before=` with the `X-Next-Cursor`
  value.
- Breaking: the SMTP "Send test" button always mails your own account
  address.
- Breaking: a form linked to an existing layer cannot be saved with a
  repeat group that has no related table in that layer. The designer
  names the group to fix.
- Breaking: at most 8 fields per layer and 100 per organization get a
  search index. Others still search, more slowly, and are listed as
  skipped.
- Breaking: each person can have at most 5 script runs queued or
  running at once.
- Breaking: a housekeeping schedule that is not Off now always runs
  the account end-date check and the Keycloak user sync.
- Breaking: a hand-typed `?type=arcgis_service`, `wms_service` or
  `wfs_service` in the New item wizard opens Connected service.
- Breaking (Android): signed out, the app no longer lists collections
  cached on the device. Each person sees only the collections, drafts
  and unsynced edits they made on that portal.

### Fixed

- Self-hosted deploys now run the deploy script of the release being
  installed. Before, everything after the checkout sync ran the
  previous release's script, so deploy fixes took effect one release
  late.
- The database container is no longer recreated on every deploy when
  its image has not changed. Each deploy used to restart Postgres for
  about 25 seconds.
- Deploys no longer warn that offline_access could not be added to
  the default role when it is already there.
- Forms made with "Start from a data layer" save repeat group answers
  into the matching related table of that layer.
- The field collect form's Submit button is disabled while saving.
- Offline form responses no longer upload the same photos again after
  a failed sync.
- Photos and clips added to an online form show their preview and clip
  length before you submit.
- Clicking a chart in a custom app no longer empties a layer whose
  filter uses "match any".
- "Use as filter" in the attribute table filters to exactly the
  selected features (up to 1,000), including ones not on the loaded
  page.
- CSV and GeoParquet exports of a layer with no defined fields include
  the attributes.
- A housekeeping run interrupted by a restart no longer shows as
  running and no longer blocks Run now.
- NAS installs: after an upgrade or a settings change, services wait
  for the new boot to finish.
- A built-in starter you delete and purge no longer comes back.
- Changing the backup folder no longer hides older backups.
- Images uploaded through an app's image picker are deleted when their
  File item is purged.
- Android: an edit whose send may have reached the server is checked
  on the server before it is sent again.

### Removed

- The "New user invited" notification toggle and template, which
  never sent anything. Invite emails still come from the sign-in
  service.

### Correction to 1.5.0

- The 1.5.0 notes say Editor apps load only the features in view. That
  is not what shipped. Editor apps add a viewport request, but they
  still download each editable layer whole, because the attribute
  table, search and form view read from that full copy, and they
  download it again after each save or undo. Large layers are as slow
  to open in an Editor app as in 1.4.3. Viewer apps do draw from map
  tiles as described.

## [1.5.0] - 2026-11-12

Reliability release. It finishes the full code review that 1.4.3
started: every remaining significant and minor finding is fixed or
tracked. Upgrade every install. Read these before upgrading:

- Some requests that used to be accepted are now refused (see
  Changed): uploads of map icons, tile layers and point clouds need
  the contributor or admin role; a feature whose geometry type does
  not match its layer gets a 400; inline share area limits must be
  closed WGS84 polygons; unsafe theme tokens are dropped on save.
- Changing the SMTP server, port or user now needs the SMTP password
  again, and the password is only sent over TLS unless
  `SMTP_ALLOW_PLAINTEXT_AUTH=true` is set for a trusted local relay.
- Browsers drop their offline tile and map data caches once after
  this upgrade; field devices re-download offline areas on next sync.
  From now on these caches survive updates.
- Editor apps now load the features in view (up to 5,000 per layer)
  instead of each editable layer whole.

### Security

- A disabled account is signed out of the API at once.
- Notification template previews render in a sandboxed frame.
- A link from another site to the sign-out route no longer signs you
  out silently.
- Item thumbnails are no longer kept in the browser cache after
  sign-out.
- Listing a PostGIS Live database's tables needs edit rights on the
  connection.
- Profile pictures must be uploaded through the portal.
- A boundary clip can no longer use a private boundary from another
  organization, and editors limited to their own rows or an area no
  longer see other people's rows in sync conflicts.
- Records searches refuse a filter they cannot apply instead of
  returning everything.
- Markup co-editing drops people whose access was removed.
- Large uploads are checked for permission and disk space before
  they are received.
- Sign-in provider settings are locked in public-testing mode.
- Outbound fetches time out after 30 seconds by default, including
  the body.
- People with edit access to an item can no longer make it public or
  remove its geographic limit; only the owner or an admin can. If the
  boundary behind a share or an organization-wide limit is deleted,
  the people it limited see nothing until it points at a live
  boundary.
- An Editor target set to "Only rows they authored" is now enforced
  on update and delete.

### Changed

- Breaking: uploading map icons, tile layers and point clouds needs
  the contributor or admin role.
- Breaking: a local or private AI endpoint can only be configured by
  admins of the operator organization.
- Breaking (API): a feature whose geometry type does not match a
  layer declared as point, line or polygon is refused with 400
  `geometry_type_mismatch`. Multi forms of the same type, null
  geometry and undeclared layers are still accepted.
- Breaking (API): sharing with an inline area restriction
  (`geoLimit`) needs a closed WGS84 Polygon, MultiPolygon or a
  collection of them.
- Breaking (API): theme items no longer store tokens that are not
  `--app-*` CSS values or that could load a URL.
- Breaking: changing the SMTP server, port or user requires entering
  the SMTP password again. The SMTP password is only sent over TLS;
  set `SMTP_ALLOW_PLAINTEXT_AUTH=true` for a trusted local relay.
- Breaking: a form can send submission copies to at most 10 extra
  addresses.
- The backup folder must be inside the deployment's backup folder or
  one listed in `BACKUP_ALLOWED_DIRS`.
- Queued emails that wait more than 48 hours for the mail server are
  dropped.
- Each user can have at most 5 analysis jobs waiting or running, and
  each organization 20.
- Old script runs are cleaned up: the newest 100 finished runs per
  script are kept.
- Editor apps load only the features in view (up to 5,000 per layer
  per view). At low zoom on very large layers, not every feature is
  drawn at once. Viewer apps draw target layers from map tiles.
- The Add feature widget no longer offers line and polygon layers,
  which it could only fill with a point.
- Export widget Excel files from vector-tile layers no longer include
  a WKT column.
- Adding markup no longer changes a map's "updated" time.
- Toggles that had no effect are hidden: Attribute table and Legend in
  the viewer builder, Query and Legend in form Responses settings, and
  "Default look-back" and "Hide submitter" are disabled until the
  Responses page uses them.
- The basemap Probe tab is shown only to org admins.
- Feedback opens on New items only.
- Offline mode and the installable app work on portals served at a
  `.local` address.
- Map icons uploaded by users are publicly readable, like the
  built-in icons, so they show on public maps.
- An out-of-range `GRATIS_SESSION_IDLE_SECONDS` is clamped with a
  warning instead of turning the idle timeout off.

### Added

- Derived layers: Filter, Calculate field and Group by + aggregate
  can be added from the builder.
- The offline delta endpoint takes an optional `bbox`; the field app
  sends the area it downloaded.
- The items list API takes a `sourceItemId` filter.
- Python client: `find_items` takes `offset`; new `iter_items` walks
  every match; `add_features` returns the portal's real counts and
  feature ids.
- Admin Field Device Queues reports large queues.

### Fixed

#### Data, sharing and items

- Feature lists and OGC paging no longer come back short or empty
  after features are deleted or a layer is replaced.
- Deleting a folder no longer moves other people's folders to the
  trash. Folder edits no longer drop items you cannot see or items in
  the trash, and smart folders keep their saved search.
- Bulk "Share with org" and "Make public" keep each item's geographic
  scope. Apply folder sharing keeps each share's end date.
- People with an edit share can edit forms, pick lists, viewers, web
  apps, print templates, scripts and services from the item page.
- Importing features reports the real result. CSV, Excel and GeoJSON
  exports from the Attributes tab contain the whole layer with
  shapes. CSV exports that hit an error fail visibly.
- Saving a row in the Attributes tab or Editor form changes only the
  fields you edited.
- Sorting and searching the attribute table work on the whole layer,
  and "Use as filter" filters to exactly the selected rows.
- Files with non-Latin names download again.
- GeoParquet export works with field names that differ only by case.
- Derived layers with number filters, calculations, calculate
  geometry, aggregate, spatial join or contour load. Buffer by a
  field works on chained layers. Searches by distance no longer miss
  results to the east and west.
- PostGIS Live tables with more than 50 columns load and show their
  fields in pickers.
- ArcGIS imports keep date fields, copy attachments, keep same-named
  layers apart and report an expired token. CSV imports matched to
  places import every row, and codes with leading zeros stay text.
- Bundle export includes every related table level, keeps photos on
  large layers and opens in Excel. XLSX import works again.
- Deleting a user who still owns items or groups is refused with a
  clear message. The Users page shows every user.
- In-portal restore completes and restored files keep their type.
- Scheduled cleanup no longer trashes built-in basemaps, themes,
  templates or org and public items.
- The Keycloak user sync no longer soft-deletes client service
  accounts.

#### Maps, apps and printing

- "Zoom to extent" works for hosted data layers in maps and Editor
  apps. Selection tools work on rotated maps.
- The legend matches the map; class breaks and categories no longer
  produce styles the map rejects.
- Basemap switches no longer move the camera back; search has no
  stuck spinner or false "No places found".
- Saving a map no longer overwrites markup others added; markup pins
  are no longer lost.
- In the app designer, drag and drop inside containers works, layer
  pickers handle removed layers, and Edit mode no longer uses CPU
  continuously. The Export widget exports what is on screen.
- Printed PDFs draw layers in the map's order, honor filters and
  time-bin colours, use your time zone and size the scale bar for
  the printed scale.
- OGC API clients such as QGIS page through large public layers
  quickly; CSW harvesters page past 50 records; WebMap export and
  import keep hidden layers and opacity.
- Uploaded SVG map icons draw correctly and show on maps again.
- 4-band images such as NAIP draw as XYZ tiles; mosaics hold at most
  500 images and one build runs at a time.
- MapServer services whose URL needs its own query parameters can be
  added.

#### Forms

- Responses with checkbox, ranking or multi image-choice answers
  reach the results layer. File, audio and video questions attach
  and submit; hidden sections no longer block a submission.
- Dragging a question onto another no longer deletes it; conditions
  work as labelled and follow renames.
- Form submissions sent twice at once no longer send emails twice.
  Calculated answers that depend on other calculated answers are
  stored correctly.
- Receipt PDFs show accented letters; the submissions list pages
  past the newest 500.

#### Field app and offline

- An edit saved while a sync is running is no longer lost or sent
  with old values. Signature and photo answers upload once.
- Editing a feature no longer overwrites a colleague's newer changes.
  View-only layers cannot be edited from the field map.
- Offline areas are no longer wiped when the area list fails to load,
  and an interrupted download is reported as incomplete.
- Edits saved offline in an earlier session sync when the app opens
  with signal.
- Refreshing an offline area downloads only the changes for that
  area.
- Android: editing a feature twice with a sync in between no longer
  makes a conflict; one failing edit no longer stops a sync; large
  basemaps download on slow links; refreshing large layers uses far
  less memory and never leaves a layer empty; large server deletes
  apply on Android 9 to 11.

#### Admin and operations

- Release builds are no longer blocked when a later push cancels the
  release commit's CI.
- The API no longer logs a 403 at startup about QGIS plugin
  redirects; deploy sets those redirects.
- Fresh installs protect the master admin account at first sign-in,
  and "Require an authenticator" applies to existing accounts.
- Housekeeping, backup schedule and restore dialogs behave as
  documented. Creating a backup from the Updates page no longer
  times out.
- NAS installs: public domains, TLS changes and admin edits behave as
  documented.
- Invalid query values return clear 400 errors instead of server
  errors.

Several hundred smaller fixes are listed in the pull requests for
this release (#704 to #724).

## [1.4.3] - 2026-11-12

Security and data-safety release, from a full review of the code.
Upgrade every install. Two changes need attention:

- Rows of user data layers may have been deleted by the hourly OSM
  cache cleanup on earlier versions (see Fixed). Those rows can only
  come back from a backup taken before the cleanup ran.
- A form whose format pattern uses lookahead, lookbehind or
  backreferences can no longer be saved; change the pattern before
  editing that form.

### Security

- Analysis tools check the caller's access to every layer they read,
  not only the target layer, and refuse layers shared with a row or
  area limit. Parameters a tool author fixed can no longer be changed
  by the request, and tool runs that query OpenStreetMap use the same
  area, preset and feature caps as the OSM query page.
- Folder contents and the trash list hide the same item settings the
  item list hides from people who cannot edit an item.
- Item references saved in maps and apps must be plain ids. Pages that
  build API addresses from saved item data check those ids before any
  request is sent, and the API refuses to store a reference that is
  not a plain id.
- GDAL in portal-api no longer loads the drivers that read other files
  or URLs named inside a file (VRT, tile index, web service
  descriptions), so an upload cannot make the server fetch anything.
  Raster tile uploads must be real GeoTIFF or JPEG 2000 files, checked
  by their first bytes, and every GDAL command reads them with that
  one driver.
- Form format patterns are matched with a linear-time engine
  everywhere forms run, so one answer can no longer stall the server.
  URL cleanup, county matching in CSV imports and the SVG icon cleaner
  no longer slow down sharply on long or crafted input.
- One request can no longer exhaust the API's memory or hold its
  database. Opening a file in the browser (Import into editor) accepts
  files up to 100 MB and 250,000 features, and the API yields to other
  requests while it reads. Large KML text, crafted PMTiles archives
  and very large edits that end in a sync conflict are all bounded.
  Derived-layer previews obey the same 10 step limit as saved recipes,
  and a fishnet refuses to build more than a million cells wherever it
  runs.
- Server-rendered pages pass the visitor's address to the API, so the
  per-address rate limit counts each visitor separately instead of all
  of them together.

### Fixed

- The hourly OSM cache cleanup no longer deletes rows of user data
  layers. It removed expired cache rows by physical row position,
  which is only unique inside one monthly partition of the feature
  log, so each cleanup also deleted the rows at the same positions in
  older months. It now matches rows by key and scope and refuses any
  scope that is not an OSM cache scope.
- Clicking another feature while an attribute form is open opens that
  feature's own values. The form kept the first feature's values and
  saved them onto the second, in the Editor app, the custom app Edit
  widget and the field app's related records.
- Inline edits in the attribute table save to the record that was
  double-clicked, even when the table refreshes while you type, and
  send only the changed field, so they no longer undo another editor's
  changes or fail on layers that allow only some fields.
- The custom app Edit widget loads the full feature before editing
  instead of the trimmed map tile copy.
- An attribute edit made in the field app while offline (or when the
  connection dropped) no longer replaces the feature's shape with the
  clipped, simplified copy drawn on the map.
- A correction made to a field capture after the app had already sent
  it, but before the sync finished, is no longer lost.

## [1.4.2] - 2026-11-11

Patch release. Purging a data layer works again for layers of any
real size: on 1.4.1 even a 468,000 polygon layer failed to purge and
left its rows behind. Nothing here is breaking.

### Fixed

- Purging a large data layer no longer fails with "canceling statement
  due to statement timeout". Deleting a layer's rows ran into the 30 s
  limit the app's database role carries, so purge failed for any
  sizable layer (a 468,000 polygon layer failed on the demo) and the
  rows stayed behind for good, in the nightly trash sweep too. That
  one delete now lifts the limit for itself, and the web app gives
  purge the same 15 minute budget as an import. Refs #573

## [1.4.1] - 2026-11-10

Patch release. File imports from the create wizard work again: in
1.4.0 every upload failed with a 502 right after it finished. VPS
deploys also pick up Caddyfile changes and clean up retired
containers on their own. Nothing here is breaking.

### Fixed

- Imports, exports and backup restores no longer fail at once with
  "The portal API could not be reached. (502)". Every call the web
  app gives a long time budget (finishing an upload, per-layer import,
  GeoParquet export, backup restore, the wizard's file probe) failed
  before it reached the API: the web app handed a connection setting
  from the undici package (version 8) to the fetch built into Node 24
  (undici 7), and the two do not fit together. In 1.4.0 that broke
  every file upload in the create wizard, whatever its size. Those
  calls now use undici's own fetch, so the pair always matches. The
  web app's log also gives the underlying reason when a call to the
  API fails, not only "fetch failed". Refs #573
- VPS deploys now pick up a changed Caddyfile. Caddy mounts the single
  file `infra/Caddyfile`, and a git checkout replaces that file, so the
  running Caddy kept the old config until something restarted it. After
  the 1.4.0 deploy the demo still capped uploads at 1 GB. `deploy.sh`
  now compares the Caddyfile Caddy sees with the one on disk and
  restarts Caddy when they differ.
- VPS deploys remove containers whose service left the compose file.
  On Docker Compose v5.3.1, `up -d --remove-orphans` only warned about
  the retired pg_tileserv container and left it running. `deploy.sh`
  now removes such containers itself. Profile services that are off
  (scripts) and one-off `compose run` containers are left alone.

## [1.4.0] - 2026-11-10

Minor release. Imports of any size now upload straight to storage and
can resume after a dropped connection, point symbols are fixed and can
be PNG or JPEG images, and release images publish without a manual
re-run. Nothing here is breaking.

### Added

- Map point symbols can now be PNG or JPEG images, not only SVG. Use
  "+ Image" in the icon picker. The server checks that the file really
  is a PNG or JPEG, caps uploads at 2 MB and 4096 x 4096 pixels, and
  stores a cleaned PNG of at most 256 px on the long side with all
  metadata removed. Image icons keep their own colors, so the tint
  option is hidden for them. (#686)

### Fixed

- Release images publish on their own again. Since 1.3.0's publish
  gate, a release tag refused to publish while CI on its commit was
  still running, which it always is right after the merge, so images
  needed a manual re-run. A tag now waits up to an hour for CI and
  Security to finish. Publish runs for the same commit also queue
  instead of running side by side. (#684)
- Large imports no longer stop at 1 GB or after 5 minutes. A 1.4 GB
  GeoPackage froze at 67% because Caddy capped the request body at
  1 GB and both Node servers dropped requests slower than 5 minutes.
  The create wizard and Import features now send the file straight to
  storage in parts. A dropped connection or a closed tab loses only
  the parts in flight: pick the same file again and the upload resumes
  where it stopped. Cancel removes the partial upload. There is no
  fixed size limit beyond a 50 GB sanity ceiling. The server checks
  its free disk before the upload starts and says how much is free
  and how much is needed when the file will not fit. On the item page,
  spatial files of 64 MB or more now take this path and import as a
  background job. Refs #573
- The older multipart `POST /ingest/stage` path stays for scripts. Its
  1 GB cap is raised to the same 50 GB ceiling, portal-api no longer
  ends a request after 5 minutes, and the Caddy body cap in the VPS
  Caddyfile and the NAS compose is raised to match.
  Upgrade note: NAS installs pick up the new Caddy cap when the
  bootstrap container rewrites the Caddyfile on the next start.
- Point icons with a circle or rounded square background now sit in
  the middle of the shape and fit inside it, with even padding, at any
  icon size. Before, the icon stood above the shape and was larger
  than it. The rounded square is now drawn as a real rounded square
  instead of a circle. Clicking the background selects the point.
  (#686)
- Tinted point icons are sharp again at any color and on high-DPI
  screens. The tint image spread each edge over several pixels, which
  made recolored icons look blurry. (#686)
- Uploaded SVG icons with a wide or tall shape keep their proportions
  instead of being stretched into a square. (#686)

## [1.3.0] - 2026-11-09

Minor release. Security hardening, a large set of audit fixes, and new
tile features. Ten changes tighten the public surface for security and
are marked `Breaking:` under the security exception in
docs/VERSIONING.md. Read those and the `Upgrade note:` lines before
upgrading.

### Added

- KML and KMZ imports keep the attributes stored in each placemark's
  `ExtendedData` (both `Data` and typed `SchemaData`), not only Name and
  Description. Each layer's extra columns are attached only when its
  placemarks line up one to one with what GDAL read; otherwise the layer
  imports as before. (#573)
- Opt-in host recovery for a compose project the operator names twice.
  The real names (`gratis-gis-prod`, `gratis-gis`) are accepted, and
  each script first checks that the named project really has the
  Postgres, Keycloak, and MinIO containers and that every running
  container with its compose label is a known service. `--env-file`
  is passed to every compose call. `infra/recovery/capture.sh`
  stops the writers that project is actually running, found by label,
  including MinIO, then dumps the portal database and the Keycloak database and
  copies the MinIO data directory. The copy uses a separate image with
  no published ports and no network, because the MinIO image has no
  `tar` and a bucket Deny does not stop root or an IAM Allow. If the
  API is not in the compose file, capture continues only when
  `GRATIS_RECOVERY_EXTERNAL_API=stopped`. Only containers a run
  stopped are started again, including when it fails. Each capture
  writes a new `bundle-<UTC time>.tar.enc` and moves the
  `latest.tar.enc` link; it never replaces or deletes an earlier
  bundle, and plaintext only exists in a 0700 staging directory that
  is removed on every exit. The bundle is sealed with streaming,
  chunked AES-256-GCM (scrypt N=2^17 with a random salt, a random IV,
  and the header authenticated), so its size is limited by disk, and
  decryption verifies every chunk before any plaintext is moved into
  place. The recovery passphrase is read from a file and is not stored
  in the bundle or passed as an argument value. Secret files named
  with `--secret-file` are sealed separately with a different key;
  `unseal-secrets.sh` opens that archive. The credential encryption
  key is not in the data bundle; the manifest records only its
  fingerprint. `restore.sh` refuses a different credential key, a
  changed byte, or a bundle whose recorded container image ids or
  latest Prisma migration differ from the running stack unless
  `--allow-version-mismatch` is passed. Only after those checks does
  it raise maintenance, stop the same writers capture stops, and seal
  the current state as a pre-restore safety bundle; if that fails,
  nothing is restored. Each database is restored in one transaction
  that stops on the first error. A failure before any data changes
  starts the writers again and removes a maintenance file it created
  (one that already existed is never removed, and an earlier partial
  status is kept); a
  failure after it leaves writers stopped, keeps the maintenance file
  so the API returns 503, and prints the safety bundle to roll back
  to. `offhost.sh` makes a verified secondary file copy and refuses to
  overwrite; a same-disk copy is labeled as such and is not off-site
  or immutable. The in-portal `tar.gz` version is unchanged. The admin
  backup health response includes a failure sentence when
  `GRATIS_RECOVERY_STATUS_FILE` points at a failed status, and the
  backup page shows that sentence. A failed status can be mailed
  through the existing mail transport when `GRATIS_RECOVERY_NOTICE_TO`
  is set; the test uses a sink and does not send mail. WAL
  point-in-time recovery is not part of this bundle.
- An install can set `GRATIS_FEATURE_QUERY_PAGE=required` so an unpaged feature read is refused, with the csv and geoparquet routes left as the full export. Unset keeps the existing stream. The response names the csv route in `X-Gratis-Export`.
- `infra/origin-preflight.mjs` prints the origin mismatch a sign-in page already refuses, including a Tailscale name. `infra/low-ram-warn.sh` warns under 2 GiB available and does not change `GRATIS_ANALYSIS`.
- `infra/field-bundle/read-recovery.mjs` reads a device offline-recovery zip back into records and file bytes. It restores only what that file contains.
- Field mode can save a zip of unsynced edits and the photo or file
  bytes that have not uploaded yet. The file is named
  `pending-<deployment>-<user>-<date>.zip` and contains
  `pending-edits.json` plus `files/`. It is a copy on the device, not
  a portal backup, and the server still does not receive those rows
  until sync. The field menu says that in English, Spanish,
  Brazilian Portuguese, French, and German. No server change.
- Opt-in WAL point-in-time recovery for a throwaway compose project
  the operator names twice (`infra/wal`). `archive_mode` is not
  turned on for the dev, NAS, or VPS stacks. A synthetic drill takes
  a base backup, writes two rows, and recovers to a timestamp between
  them. The recovered database has the earlier row only. This does
  not change the PostgreSQL 17 runtime of an ordinary install.
- Form location questions can be answered on a map. In the default
  `auto` mode the GPS button now sits above a small map: tap it or
  drag the pin to report a spot you are not standing on, or when
  there is no fix. `map` mode shows only the map, and falls back to
  GPS and typed coordinates if the map cannot load. The schema always
  offered both modes, but the runtime drew GPS and lat/lon boxes
  only. **Note:** existing geopoint questions in `auto` mode (the
  default) now show the map as well.
- Signature questions can be answered. A signature pad saves one PNG
  as an attachment: uploaded right away when online, like a photo, or
  with the submission's other attachments when it syncs (the respond
  page's outbox and the field app's queue both upload it first, so it
  is never stored as base64). The server accepts only a PNG data URL
  of up to 512 KB, or a storage or http(s) URL. **Note:** a required
  signature is now enforced (it was skipped as uncapturable), so
  existing forms with a required signature start rejecting
  submissions without one. The Android app skips signature questions
  until it has a pad, so on Android a required one cannot be answered
  yet.

- Org admins can list imports and analyses for their organization,
  and cancel or retry only the states those jobs support. Every job
  read and write is scoped to the admin's organization. Cancel is one
  conditional write, so a job that already finished is refused. A
  retry checks that the original item and requester are still in the
  organization and keeps the original requester. Install-wide backups
  stay on the Backup page. An upload or import is refused when the
  staging disk does not have room for it, and its byte hold is
  released when the import finishes, fails, or is cancelled. There
  are no per-org storage or concurrency caps. The free-space check
  measures the `STAGING_DIR` volume when it is set. Admins of the
  operator organization can read service readiness with a short
  timeout and turn maintenance on, like install-wide backup; other
  org admins see a note instead of those panels, and their
  diagnostics bundle leaves out install-wide backup counts and
  readiness. Public health stays the database check. A failed restore
  stays on until a restore finishes; acknowledging it does not resume
  a partial database. A backup that fails queues one notice through
  the existing notification settings. Rotating the credential
  encryption key is not supported yet. `GRATIS_ANALYSIS` stays on
  unless the install sets it off.
- A bulk import commit now waits for the WAL flush. An append
  removes only create rows that the same transaction just inserted
  when that entity already has a live observation, or when the load
  inserted the same entity twice. The comparison uses this
  transaction's xid, so it still matches after the 32-bit counter
  wraps. Committed history, edits, other
  scopes, and duplicates that were already stored are not deleted.
  A create after a delete is kept. The import's loaded count leaves
  out those rows, and the layer's import note says how many were
  skipped because their GlobalID already exists. An append of tens of
  thousands of features no longer fails with "out of shared memory".
  Existing installs pick this up by updating the portal-api image.
  No volume reset.
- A point-cloud worker heartbeats, finishes, cancels, and publishes
  an item result only while it still holds that job's claim token.
  The item update and the token check are one statement, so a reclaim
  that commits first is the write that sticks.
  While a row is running or cancel-requested, a database trigger
  ignores updates from an older worker image that does not present
  the token. Claiming a queued row, a user cancel, the stale-job
  reclaim sweep, and the hand-off of contours and zonal statistics
  to the import step still work. The migration adds
  nullable `analysis_job.claim_token` and the trigger. Apply it
  before starting the new worker image. An old worker can keep
  running; it cannot overwrite a row a new worker has leased. No
  volume reset.
- Org admins can read a persisted audit of privileged changes
  (users, roles, sharing, ownership, backup, and admin settings),
  download the current permissions snapshot as CSV, and create a
  redacted diagnostics bundle. The Getting Started checklist counts
  enabled org admins and does not let anyone tick that item by hand.
  The audit is not the feature observation log. Existing installs
  apply the `admin_audit_event` migration by updating the portal-api
  image. No volume reset.
- Admin audit entries for IdP removal, SMTP changes, notification
  defaults and templates, and housekeeping config, runs and purges.
  (#653)
- Migration `storage_upload_grant`: a new, empty table. Upgrade note: an
  upload that was presigned before the upgrade and attached after it is
  refused once; upload the file again. (#659)
- Vector tiles can be kept on disk as well as in memory, so maps load
  quickly after an API restart. Set `TILE_CACHE_DIR` to turn it on.
  `TILE_CACHE_DISK_MAX_BYTES` (1 GiB) and `TILE_CACHE_DISK_MAX_FILES`
  (100000) cap it. (#667)
- Tile cache stats now report memory hits, disk hits and bytes on disk.
  (#667)
- Optional Prometheus metrics endpoint on portal-api at `/metrics`,
  turned on by setting `METRICS_TOKEN` (at least 32 characters). It
  reports process, HTTP, tile, tile cache, database pool and background
  job metrics. See docs/operations/metrics.md. (#668)
- Owners can set per-layer vector tile settings: fields in tiles, zoom
  range, a lower feature cap and the browser cache age. (#669)
- TileJSON 3.0.0 for every hosted layer tile route (authenticated,
  public and OGC), linked from the OGC tileset documents. (#669)
- Hosted line and polygon layers can carry one label point per feature
  in their vector tiles, so the web map labels each feature once instead
  of once per tile. (#670)

### Fixed

- Saving a large item no longer fails with 413 "request entity too
  large". The API accepted JSON bodies up to Express's 100 KB default,
  which a data layer with many related tables (around 80) crossed when
  saving its schema. The limit is now 10 MB. (#679)
- Bulk imports that take longer than 30 seconds no longer fail. The
  database role's 30 second statement limit applied to the single
  COPY statement that loads the whole file, so large shapefiles and
  geodatabases were cancelled partway through. The import transaction
  now lifts that limit for itself only. (#573)
- A bulk import no longer hangs at its first batch ("Loaded 5,000 of
  ...") when Postgres refuses a row. The import now fails with the
  database's error. Text and attribute values containing NUL
  characters, common in shapefile DBF fields, now import with the NUL
  removed instead of failing. (#573)
- Shapefile, GeoPackage and GeoJSON imports with a date column no
  longer fail every row ("is a date field but received an object") and
  import with no features. Time-only fields import as text, and a layer
  whose first feature has no geometry is no longer taken for a table.
  (#674)
- Stamping an import's source on a layer no longer rewrites the whole
  item document. It locks the row and changes only that layer's
  `source`, so a sync cursor bumped during the import can no longer go
  backwards and make field clients skip edits.
- Outbound fetches of user-supplied URLs connect only to the addresses
  the safety check already accepted. The hostname stays on the URL for
  TLS. A deleted public geographic boundary no longer reveals the
  whole layer. Install backup is limited to the operator organization.
  Thumbnail images accept raster data only. Portal session length can
  be set without changing the 365-day default or revoking Keycloak
  sessions.
- A malformed GRATIS_OPERATOR_ORG_ID no longer falls back to the
  oldest organization. No organization is the operator until it is
  fixed, and a warning is logged.
- Pinned outbound fetches read the socket only as the caller pulls,
  so a slow reader no longer buffers the body in memory. The item and
  public proxies cap the dial at their 64 MiB relay limit.
- The CI Semgrep rule now flags GeoJSON pasted into
  ST_GeomFromGeoJSON through an untagged template, and CI runs the
  rule fixtures so this cannot regress.

- An upload is stored inside the temp directory this process created
  as its file stem, with anything outside letters, digits, and `.` `_`
  `-` replaced, plus a known extension. An upload named `..`, or one
  with no usable stem or an unknown extension, is stored as `payload`
  plus that extension. GeoJSON and CSV layers keep the name of the
  picked file. The server opens that file only after the real path
  stays inside the directory. The source label kept on the item is
  that name with only letters, digits, spaces, and `.` `_` `-`. A
  staged upload records the name it was stored under, and a staging
  from before this change still loads. The progress stream does not
  repeat the upload name; a rejected import reports why it was
  rejected. Existing installs pick this up by updating the portal-api
  image. No setting change and no volume reset.
- Uploading a file to turn it into GeoJSON, or ingesting it straight
  onto a data layer, no longer holds the whole file in the API
  process. The file stays on disk, one parse runs per user, two at
  a time on each process, and the temp directory is removed when the
  request ends. The request is refused when the disk cannot hold the
  file plus 256 MB. Viewers can still use the GeoJSON parse, because
  an edit share is checked when the features are saved. Existing
  installs pick this up by updating the portal-api image. No setting
  change and no volume reset.
- The field download control now says that unsynced edits and photos
  stay on the device until they sync, and that clearing the browser
  deletes them. The same sentence is in Spanish, Brazilian Portuguese,
  French, and German. No server change.
- The fresh-checkout partition check accepts the Prisma database URL
  from the quickstart. That URL includes `schema` as a query
  parameter, which `psql` rejects. The check removes only that key
  and leaves the rest of the URL, including percent-encoding,
  unchanged. It does not print the URL.
- A COPY import, including a replace, now stamps the layer sync
  cursor in the same transaction as the rows. The stamp is written
  after the copy stream closes and before commit, on that
  connection. Cancelling or a failed read leaves the cursor where
  it was. A replace writes a delete observation for each live
  feature the new file does not contain, so a device that already
  has a cursor sees those removals. An import that lands no rows
  does not move the cursor.
- Saving a feature, deleting one, importing rows, or running
  Calculate Field advances that layer's sync cursor only when the
  observation itself commits. A conflicting edit, a retried import
  that was already stored, or a write that rolls back leaves the
  cursor where it was. Calculate Field refuses a row whose head
  changed and records that conflict. Two people editing the same
  feature from the same head produce one saved edit and one conflict.
  Existing installs pick this up by updating the portal-api image.
  No migration and no volume reset.
- A form submission whose paired data layer did not get the mirror
  row is retried three times, and once a minute the process that
  holds the cron lock looks for submissions from the last 7 days,
  on forms and layers that are not in the trash, that still have no
  live observation, and mirrors them again. A submission that keeps
  failing backs off (5 minutes, doubling to 6 hours) so it cannot
  starve newer ones. Linking a layer to an older form does not
  backfill its history. That pass keeps its own timer.
  It does not register another application-wide scheduler. The feature
  id is the submission id, so a
  retry does not create a second feature. Followers do not run the
  repair. Existing installs pick this up by updating the portal-api
  image. No migration and no volume reset.
- Admin backup help described a different backup system (`mc mirror`,
  S3 and SFTP destinations, no in-portal restore). The help page now
  matches the archive the portal writes: a portal database dump plus
  object storage, Keycloak and the encryption key not included, and
  maintenance left on if restore fails. The backup screen no longer
  says a fresh install can be restored just by recreating users.
  `infra/restore-maintenance.sh` refuses to clear maintenance unless
  `user`, `item`, `organization`, `system_setting`, `observation`,
  and `_prisma_migrations` exist and no migration is unfinished.
  That is not a proof the data is a consistent restore. The script
  says so. It does not delete volumes.
  `infra/reset-portal-password.sh` resets one Keycloak user from the
  host without deleting data and without opening the master realm on
  the proxy. The NAS second-boot log no longer says to delete volumes
  to get a new password. Existing installs pick up the docs and
  scripts by updating the checkout. No volume reset. A paste-only NAS
  install copies the script onto the host. No setting change inside
  the portal.
- The portal-api image build can compile `gdal-async` from source.
  That package's node-gyp step runs `npm`, and the image had deleted
  npm in the base stage before `pnpm fetch`. npm is copied back into
  the build stage only. The runtime image is still based on the stage
  that deletes npm, and the build fails if `/usr/local/bin/npm` is
  present there. No Trivy ignore was added. The point-cloud model
  download is unchanged.
- Dependabot patch and minor updates never squash-merged. The
  auto-merge job marked a grouped update eligible, then stopped
  because `gh pr view --json author` reports the bot as
  `app/dependabot`. The account on the REST pull request is
  `dependabot[bot]` with type `Bot`, which is what the gate checks
  now. Each commit still has to be from that bot and verified.
- Portal web production build. The My location helper used the `in`
  operator in a function-parameter default, which the Next.js
  compiler rejects, so `next build` and the portal-web image scan
  failed.
- Data layer import of a zipped shapefile, KMZ, GeoPackage, or
  GeoJSON. The server allowlist split driver names on spaces, so
  `ESRI Shapefile` was rejected after GDAL opened the file. A KMZ
  was opened as a raw path, which needs a GDAL build with LIBKML;
  it is now opened at the `.kml` inside the zip. A GeoPackage whose
  catalog could not be read was treated as having no feature tables.
  GeoJSON added from the data layer schema used to save fields and
  drop the rows. Creating the item, or saving the schema, now loads
  the features. Dashboards can use the layer after that import
  finishes. Existing installs pick this up by updating the portal
  images. No setting change and no volume reset.
- Tailscale sign-in on a home NAS no longer sends the browser to the
  LAN address saved at first boot. Sign-in stays on `GRATIS_BASE_URL`.
  Opening another host shows that setting instead of starting
  Keycloak, and Caddy does not proxy `/auth` for any other host.
  Changing `GRATIS_BASE_URL` and restarting updates Keycloak's
  redirect URIs and frontend URL in place. Keep the volumes. Existing
  installs set `GRATIS_BASE_URL` to the Tailscale HTTPS name (or the
  `http://100.x` address) and restart.
- Address search on the home NAS compose file. The browser calls
  `/api/geocode?q=...`. Caddy only sent `/api/geocode/*` to the web
  app, so the exact path reached portal-api and came back as
  `Cannot GET /api/geocode`. The same matcher is fixed in the
  production Caddyfile. With no local Nominatim configured, the web
  app still falls back to the public Nominatim service. That needs
  outbound HTTPS from the NAS. Set `NOMINATIM_PUBLIC_FALLBACK=0` to
  keep queries on a configured geocoder only.
- My location on plain HTTP. The browser blocks GPS outside a secure
  context (`https://` or localhost). The button now says that, and
  that address search is separate. It does not allow GPS on insecure
  origins. On a home NAS, Tailscale Serve with the MagicDNS name is
  the way to get a secure page. No volume reset.
- Map builder: the basemap menu opens again. The toolbar scrolled
  sideways (`overflow-x-auto`), which also clips vertically, so the
  menu dropping below the header was cut off. The toolbar wraps
  instead.
- Form designer: in choice and matrix rows the label box is no longer
  squeezed to a sliver beside the value box. Both inputs carried
  `w-full` plus a fixed width, and `w-full` won.
- Upgrade note: NAS (TrueNAS, Dockge): paste the new
  `docker-compose.nas.yml` over the app and start it. Existing volumes
  (`boot`, `pgdata`, `miniodata`, `caddy-data`, `portal-api-backups`,
  `pointcloud-scratch`) are kept; Compose creates the empty `gg-staging`
  volume. Until you do, the Updates page reports the compose file as out
  of date. (#614)
- Breaking: MCP setups that use `run_tool` or
  `create_data_layer_from_geojson` must add `GRATIS_MCP_ALLOW_WRITES=1`
  to the server env, and `GRATIS_MCP_MAX_ACCESS=org` or `public` if
  agents should share layers that widely. Tool results are now text with
  an envelope around the JSON, so anything parsing the raw text should
  strip the first two lines and the last line. (#615)
- Upgrade note: VPS: run `./infra/deploy.sh`. A setting you already put
  in `.env.prod` and thought was active now takes effect. Check
  `NOMINATIM_PUBLIC_FALLBACK`, `GRATIS_SESSION_*` and the retention
  values before deploying. (#619)
- Upgrade note: Public demo: set `PORTAL_LOCK_ADMIN_TIER=true` in
  `.env.prod`. (#619)
- Upgrade note: NAS: paste the new compose file (revision 3). All
  volumes are kept. (#619)
- Upgrade note: Third-party delta clients should switch to
  `since=nextSince&after=nextAfter` when `truncated` is true. Clients
  that keep paging by `since` alone see no change in the response shape
  but can still miss rows of a large batch. (#621)
- Upgrade note: VPS: run `./infra/deploy.sh`. NAS: paste compose
  revision 3 (#619) and start; the bootstrap applies the fix on start.
  (#626)
- Upgrade note: Public demo: add `portal-api-admin` to `JWT_ALLOWED_AZP`
  if the pre-snapshot purge 401s (see docs/auth-model.md). (#626)
- Breaking: VPS: `./infra/deploy.sh` removes the pg_tileserv
  container. If `.env.prod` has `GG_API_REPLICAS=1` (older bootstrap
  output), the API now runs one replica; delete the line or set 2 to
  keep two. (#632)
- Upgrade note: VPS with scripts: compose recreates `gg-script-net` for
  the new `ip_range`, which recreates the containers attached to it. Add
  `COMPOSE_PROFILES=scripts` to `.env.prod` so deploys rebuild the
  script services. (#632)
- Upgrade note: NAS: paste compose revision 3 (#619 and this PR). (#632)
- Upgrade note: Forms that already link to a layer in another org, or to
  a non-paired layer their owner can no longer edit, stop mirroring new
  submissions. The submissions are still stored on the form. Org admins
  can relink the form in the designer. (#642)
- Breaking: Saving a form with an invalid format pattern now fails
  until the pattern is fixed. (#642)
- Breaking: Editors on org or public layers with an own-rows-only
  policy, or with an edit share narrowed by row scope or area, can no
  longer edit outside that scope. Users limited on a derived layer's
  input see the derived layer empty. (#646)
- Breaking: Scripts that posted to `/items/:id/ingest` or
  `/items/:id/features` for a v3 data layer now get a 400. Use the
  `/items/:id/layers/:layerId/...` routes. (#647)
- Breaking: Editors who are not the owner can no longer change the
  URL of an ArcGIS or proxied service item that has a stored credential.
  The owner or an org admin can. (#652)
- Upgrade note: Single-organization installs: no change. The only
  organization is the operator. (#653)
- Upgrade note: Installs with several organizations: admins of
  organizations other than the operator (`GRATIS_OPERATOR_ORG_ID`, or
  the oldest organization) lose Admin > Security, Admin > Feedback, the
  SMTP, queue and defaults parts of Admin > Notifications (the page
  hides them and explains why; templates still work), the housekeeping
  schedule, run, storage and orphan tools, and adding, editing or
  deleting AGO connections. Have an operator admin do these. (#653)
- Upgrade note: A malformed `GRATIS_OPERATOR_ORG_ID` now blocks all of
  these for everyone, as it already did for backup. (#653)
- Upgrade note: Migration adds `user.disabled_at`. Users disabled before
  this release are not marked until the next housekeeping run (the
  Keycloak reconcile copies `enabled`), so their keys keep working until
  then. Run Admin > Housekeeping > Run now after upgrading, or revoke
  those keys by hand. (#654)
- Upgrade note: A second Run now while a run is in progress now answers
  409. (#654)
- Breaking: An API key holder who used `PATCH /users/me` for name or
  email gets 403. (#654)
- Upgrade note: The migration builds an index on
  `notification(created_at)` without `CONCURRENTLY` (no repo pattern for
  it); on a very large table it holds a write lock for the build. (#655)
- Upgrade note: The first daily prune after upgrading may delete many
  rows (in batches). (#655)
- Upgrade note: Form extra recipients that are not plain addresses (for
  example `Name <a@b.org>`) are now skipped. (#655)
- Breaking: Existing cross-organization shares are not removed; new
  ones are refused. Find old ones with SQL (an `item_share` whose user
  or group is in another organization). (#656)
- Upgrade note: Overrides already stored for unenforced capabilities
  stay in the table and can be removed from the page; new ones are
  refused. (#656)
- Breaking: Reassigning items to a viewer is refused. Promote the
  user first. (#656)
- Breaking: A user without "share items" who imports org or public
  AGO items gets those items marked failed in the import report; the
  rest import. (#656)
- Upgrade note: Third-party map tiles and images on printed pages now
  load through portal-api, so portal-api needs outbound access to those
  hosts (it already did for the address check). Each request is one DNS
  lookup in portal-api instead of one per origin per render. (#657)
- Upgrade note: Before this fix, two items or attachments could name the
  same storage key. Those rows are left as they are. Downloads resolve a
  shared key to the row created first (item `created_at`, or attachment
  `created_at`), which is never the copy. Purge and attachment remove
  leave a shared object in place while any other row still names it.
  (#659)
- Upgrade note: To review shared storage keys after upgrading, run the
  read-only query in the PR description. (#659)
- Security: Python client: `download_attachment` into a directory can no
  longer write outside it when an attachment's stored file name contains
  path parts. (#613)
- Python client: a 503 with a numeric Retry-After raises
  `RateLimitError` instead of `PortalError`. Scripts that caught
  `PortalError` still catch it (it is a subclass). (#613)
- Python client: `export_layer` docs no longer claim csv is capped at
  100,000 rows. (#613)
- NAS: creating a data layer from an uploaded file no longer leaves the
  layer empty with "Source file expired". portal-api and portal-worker
  now share the `gg-staging` volume. (#614)
- Published images report the compose revision set in their Dockerfiles,
  so the Updates page can warn about an outdated NAS compose file.
  (#614)
- Security: MCP server: write tools are off by default; set
  `GRATIS_MCP_ALLOW_WRITES=1` to enable them. (#615)
- Security: MCP server: write tools can only create or append into
  private layers unless `GRATIS_MCP_MAX_ACCESS` is set to `org` or
  `public`. (#615)
- Security: MCP server: portal and OSM content in tool results is
  wrapped in a delimited untrusted-data block. (#615)
- MCP server: `list_items` search now filters (it sent `query`, which
  the API ignores). (#615)
- MCP server: `read_layer_features` without `layerKey` now honours its
  limit. (#615)
- MCP server: a failed batch in `create_data_layer_from_geojson` returns
  the new item id and progress instead of orphaning the item, and counts
  are no longer over-reported. (#615)
- Security: Public item titles and descriptions can no longer break out
  of the landing page's JSON-LD block and run script. (#616)
- Security: Map legend icons no longer render markup from a layer's
  stored color. (#616)
- Security: Tool "open URL" actions only navigate to an app path or an
  http(s) URL; `javascript:` and other schemes are refused at save and
  at run time. (#616)
- Saving a tool with a non-http(s) URL, or a map with a style color that
  contains quotes or angle brackets, now returns 400. Upgrade note: an
  existing item with such a value keeps working but must be corrected
  before its next save. (#616)
- Security: Cancelling a script run now stops it. Before, the cancelled
  run kept going beside the next run and could read that run's key.
  (#617)
- Security: The script executor runs one script at a time and will not
  start a run while any process from an earlier run is alive. (#617)
- Security: Scheduled script runs only execute code the owner saved. If
  someone else edits the code, scheduled runs are skipped with a reason
  until the owner saves the script again. (#617)
- Changed: Only the owner of a script can set or change its schedule.
  Editors can still turn a schedule off. (#617)
- Upgrade note: scheduled scripts saved before this release have no
  recorded author, so their scheduled runs are skipped (with a reason in
  the run history) until the owner opens and saves the script once.
  Ownership transfer keeps the previous owner as the author, so the new
  owner must also save a transferred script before its schedule resumes.
  (#617)
- Fixed: A script that left a background process holding its output open
  could hang the script executor and block every later run. (#617)
- Security: Responses relayed by the item and public service proxies can
  no longer run as a page on the portal origin: they carry a sandbox CSP
  and nosniff, and HTML, XML, SVG and untyped bodies download instead of
  rendering. (#618)
- Security: The portal API passthrough keeps portal-api's CSP and
  nosniff headers instead of replacing them with the page policy. (#618)
- Security: The portal API passthrough refuses state-changing requests
  from another origin (403), including same-site pages such as other
  apps on the same NAS address. (#618)
- Security: The portal API passthrough refuses path segments with
  backslashes, `?`, `#` or control characters (400). (#618)
- Upgrade note: scripts that call `/api/portal/...` with a
  POST/PATCH/PUT/DELETE and send an `Origin` header must send the
  portal's own origin. Clients that send no `Origin` (curl, the QGIS
  plugin) are not affected. (#618)
- Email notifications can be turned on in the VPS and NAS stacks: set
  `NOTIFICATIONS_ENABLED=true` and configure SMTP on the admin
  Notifications page. (#619)
- `PORTAL_LOCK_ADMIN_TIER`, `NOMINATIM_URL`,
  `NOMINATIM_PUBLIC_FALLBACK`, `GRATIS_SESSION_*`,
  `CORS_ALLOWED_ORIGINS`, `ENABLE_SWAGGER`, retention settings and
  `PORTAL_BASEMAP_PMTILES_URL` set in `.env.prod` now reach the
  containers. (#619)
- NAS email links use the portal address instead of
  `http://localhost:3000`. (#619)
- The readiness check reports analysis as off when `ANALYSIS_TIERS` has
  no server-heavy tier. (#619)
- Canonical and sitemap URLs on a self-hosted VPS use `PUBLIC_URL`
  instead of gratisgis.org (rebuild needed). (#619)
- Fixed: About half of script runs failed with "Could not reach the
  script executor" when scripts were enabled, because portal-worker also
  claimed runs. Only the script-runner container claims them now. (#620)
- Fixed: Scheduled scripts kept running after the API replica that led
  at startup was replaced. Before, a leader failover silently stopped
  every schedule. (#620)
- Fixed: Cancelling a script run as it finished no longer relabels a
  successful run as cancelled. (#620)
- Field delta sync no longer skips rows when one write batch (an import,
  a replace, a Calculate Field run) is larger than a delta page. `GET
  .../delta` takes `after` and returns `nextSince` / `nextAfter` on a
  truncated page. (#621)
- A field device's first download reads the sync cursor before the data,
  so edits made during the download are no longer skipped. (#621)
- The field PWA's first download pages the GeoJSON read and works with
  `GRATIS_FEATURE_QUERY_PAGE=required`. (#621)
- Rows refreshed by delta keep `_observation_id` and the created /
  edited fields. (#621)
- Delta sync applies share row scope and geo limits per feature: a
  supervisor's edit or delete of a field worker's row now reaches that
  worker, and a feature moved out of a geo-limited share is removed from
  the device. (#621)
- Security: Offline field edits send `baseObservationId`, so a stale
  offline edit gets a conflict instead of silently overwriting a newer
  edit. (#621)
- A refreshed Keycloak token is saved to the session cookie by the
  portal API passthrough, so it is not refreshed again on every request
  until the tab regains focus. (#622)
- With `GRATIS_SESSION_IDLE_SECONDS` set, continuous work in one tab now
  counts as activity, so an active user is no longer signed out. (#622)
- Signing out ends the Keycloak session without a "Do you want to log
  out?" page. Before, walking away from that page on a shared device
  left the next person signed in as the previous user. (#622)
- Server-rendered pages and address search treat an idle-timed-out
  session as signed out. (#622)
- Android field app: delta refresh no longer skips rows of a write batch
  larger than a page, a first download reads the sync cursor before the
  data and pages the GeoJSON read, refreshed rows keep their conflict
  token, and a lost response to an update no longer parks the worker's
  own edit as a conflict. (#623)
- Security: Images, including the `edge` tag NAS installs pull, publish
  only after CI and Security pass on that commit. A manual publish from
  a branch is refused. (#624)
- Security: A High or Critical `pnpm audit` finding now fails the
  Security check. (#624)
- Security: Dependabot no longer auto-merges GitHub Actions updates.
  (#624)
- The daily prod smoke no longer runs the development-only UX fixture
  journeys against the demo. Those journeys now run on every pull
  request. (#624)
- Five infra test scripts now run in CI. (#624)
- Reads that pick the newest observation of a feature now break ties the
  same way everywhere, so tiles, lists and edit conflict checks cannot
  disagree about which edit is current. (#625)
- A number field holding an empty or non-numeric value no longer makes
  map tiles fail to load; the value shows as empty. (#625)
- Users created after a deploy, and every user but `admin` on NAS, can
  sign in to the Android field app and the QGIS plugin. (#626)
- A fresh VPS install declares `org` and `org_role` in Keycloak's user
  profile, so invited users keep their organization and can sign in.
  (#626)
- Security: The Keycloak master-realm password is no longer passed on
  the command line by the deploy, restore, seed and password-reset
  scripts. (#626)
- The form engine version is now 2. A form with a required signature
  needs field app engine 2; other forms are unaffected. (#627)
- The Android field app refuses to fill in a form that needs a newer
  form engine, instead of evaluating it with the old one. (#627)
- The Android field app starts a new, empty record when you open a form
  again, instead of reopening and overwriting your first draft. (#627)
- Fixed: Imports that waited over an hour in the queue failed with
  "Source file expired". Staged uploads are kept while an import still
  needs them. (#628)
- Fixed: The disk check for uploads and imports now counts space already
  held by other imports, across all organizations. (#628)
- Fixed: portal-worker releases an import's disk hold when the import
  finishes or fails. (#628)
- Fixed: Cancelling an import stops reading the file right away and
  frees the import queue. (#628)
- Fixed: The direct per-layer import now waits its turn like other
  uploads (one per user, two in total) and updates layer feature counts.
  (#628)
- Fixed: A feature edited while a replace import was running could
  survive the replace as an undeletable ghost and diverge on field
  clients. The replace now deletes it. (#628)
- Upgrade note: concurrent uploads that together exceed free staging
  disk are now refused with "The disk does not have room for this
  import." where before they were accepted and could fill the disk.
  (#628)
- Security: Offline form responses are sent only under the account that
  captured them. On a shared device, the next person to sign in no
  longer submits the previous person's answers as their own. (#629)
- Signing out warns about form responses that have not been sent yet,
  and the "another account left data" dialog includes them. (#629)
- A tab left open on an older build no longer blocks the offline
  database upgrade in a newer one. (#629)
- Security: Schema-break notices for a data collection go only to its
  owner and to field users who can read it. Previously anyone who
  reported the collection's id from a device received its title and
  layer names. (#630)
- Security: Uploaded GML files can no longer make the server fetch a
  remote schema URL. (#631)
- Security: ArcGIS Online and Enterprise imports no longer send your AGO
  token to third-party ArcGIS Servers that an item references. Those
  services are probed without a token. (#631)
- Security: The print renderer only loads the portal, its own pages, and
  public internet addresses. Print templates that point at internal
  hosts get a blank image. (#631)
- Fixed: Printing as a user who was deleted, or through a group in the
  trash, no longer reads the map or basemap. (#631)
- Upgrade note: a referenced ArcGIS Server that needed the AGO token
  (rare: it would have to trust the AGO identity) now imports with an
  empty layer list and a probe warning. Re-probe it from the item with
  its own credential. An Enterprise federated server that
  `/portals/self/servers` does not list behaves the same way. (#631)
- Upgrade note: print images or tiles served from a private address
  other than the portal's own `PUBLIC_URL` / `PORTAL_BASE_URL` (for
  example a LAN tile server) no longer load in printed PDFs. (#631)
- Security: The VPS stack no longer runs pg_tileserv, which served every
  geometry table, unauthenticated, with the database owner role, on the
  network the print browsers share. (#632)
- Security: NAS: the print browser and the point-cloud worker no longer
  receive the database owner, MinIO root, Keycloak or encryption secrets
  in their environment. (#632)
- Security: App containers drop all Linux capabilities and set
  no-new-privileges. (#632)
- Security: `SCRIPT_EGRESS=portal-only` now survives `deploy.sh`. (#632)
- Security: Caddy no longer trusts X-Forwarded-For from private
  addresses. (#632)
- `bootstrap.sh` refuses `--pgdata`, `--minio-data` and `--image-tag`,
  which had no effect. `GG_API_REPLICAS` and the organization name it
  asks for now take effect. (#632)
- The script executor's static address can no longer be taken by another
  container. (#632)
- The attribute table's export menu, bundle export, Calculate Field
  dialog, attachments column and edit-history headers show text instead
  of raw message keys. (#633)
- Custom app runtime messages appear in the viewer's language where a
  translation exists. (#633)
- The Magic outline tool's name and errors no longer read
  "outline-solid". (#633)
- The New Item wizard no longer shows "Â·". (#633)
- Relative times ("3 minutes ago") in the field app, comments, markup,
  admin field queues, housekeeping and service editors follow the
  selected language. (#633)
- French and Portuguese use the singular for zero ("0 élément"). (#633)
- The advertised completeness for es, fr, de and pt-BR now counts
  English sentences copied into a catalog as untranslated (90, 85, 85,
  85). (#633)
- New API keys start read only. Untick **Read only** for a key that
  writes. (#634)
- The development Nominatim no longer freezes its database by default,
  so replication keeps it current. Set `NOMINATIM_FREEZE=true` only with
  an empty `NOMINATIM_REPLICATION_URL`. (#634)
- The Branding, Roles, Housekeeping, Geocoders and Organization settings
  help pages describe the screens that exist. (#634)
- The API help's attachment upload example works as written, and the CSV
  row limit is gone from the help. (#634)
- SETUP, deployment, Nominatim, architecture and roadmap docs match the
  code. (#634)
- Security: Only org admins can rebuild geocoder search indexes. Each
  organization can hold at most 12, and they are removed when the
  geocoder is permanently deleted. (#635)
- Security: The outline tool queues at most 4 image preparations per
  person at a time and ignores views outside the imagery. (#635)
- Security: Public tool runs no longer show database error text. (#635)
- Security: An imagery layer's derived file keys must point at that
  layer type's own storage area. (#635)
- Fixed: Cancelling an analysis while its result is being imported now
  cancels it, and the import with it. (#635)
- Upgrade note: geocoder owners who are not org admins now get "Only an
  org admin can rebuild geocoder indexes." Ask an org admin to press
  Rebuild. (#635)
- Fixed: A raster analysis that fails or is cancelled now marks its
  output layer as failed with the reason, instead of leaving a blank
  layer. (#636)
- Security: The analysis worker only reads source files from the storage
  area that belongs to the source layer's type. (#636)
- Fixed: The script network fence no longer deletes the host's own
  firewall rules that happen to mention a 172.x address. (#637)
- Upgrade note: on the first run after upgrade the fence removes its old
  untagged rules and writes tagged ones. No action needed. (#637)
- Security: CSV exports of layers and the permissions report no longer
  let a text answer such as `=HYPERLINK(...)` run as a formula in a
  spreadsheet. Text cells that start with `=`, `+`, `-` or `@` get a
  leading `'`. (#638)
- The tile layer editor shows build progress without a reload. (#638)
- In a repeat group, text typed while a photo, video or signature
  uploads is no longer lost, and removed entries no longer come back.
  (#638)
- The field app's GPS accuracy circle is drawn at its true size. Print
  scale bars and the map scale token show the real distance and scale,
  and a print set to 1:50,000 renders at 1:50,000. (#638)
- Attribute tables with many editors stop re-requesting user names that
  cannot be resolved. (#638)
- Removing or inserting a derived layer step no longer shows another
  step's preview. (#638)
- Error banners show the server's message instead of raw JSON or an HTML
  error page, in sharing, map, editor, viewer, data layer, pick list,
  notifications, AGO migration, housekeeping and trash screens. (#639)
- The SMTP test shows why a test failed instead of "test failed
  (unclear)". (#639)
- A failed paired-layer update in the form designer shows the
  validator's reason. (#639)
- File sizes read the same everywhere (for example 3 GB instead of
  "3072.0 MB"). (#639)
- A Viewer or Custom app filter on the items list survives a reload or a
  shared link. (#639)
- Leaving the AGO import page stops its progress polling, and a brief
  proxy error no longer hides the import's progress. (#639)
- The asset picker rejects images over 5 MB up front, matching the
  server. (#639)
- Security: A form can only link to a data layer in its own organization
  that the person saving it can edit. Submissions are only mirrored into
  such a layer. (#642)
- Security: Form submissions follow the same access rule as other item
  reads, so expired shares and trashed forms no longer accept responses.
  (#642)
- Security: The server drops answers to hidden questions and unknown
  keys from a submission before storing or mirroring it, and recomputes
  calculated answers that do not depend on the current time. (#642)
- A text question whose format pattern does not compile no longer makes
  every submission fail with a server error. Saving such a form now
  returns a clear error. (#642)
- Scheduled backups and housekeeping keep running after the leading API
  replica restarts on its own, and schedule changes take effect on every
  replica within a minute. (#643)
- Backup settings can no longer split into two rows on a fresh
  two-replica install. Upgrade note: the migration keeps the most
  recently saved backup settings row if an install already has two.
  (#643)
- Saving an item no longer silently drops a change someone else saved a
  moment earlier. The server rebuilds the save from the latest copy, or
  returns a conflict when the client asked for one. (#645)
- Concurrent markup edits on the same map, and a markup edit during a
  map save, no longer overwrite each other. (#645)
- Reverting a data layer to a snapshot no longer moves its sync cursor
  backwards, so field clients do not skip edits made after the snapshot.
  (#645)
- Security: PATCH, DELETE and Calculate Field on a layer now honour the
  caller's share geo limit; rows outside it read as not found. (#646)
- Security: On org and public layers, a layer's own-rows-only policy and
  an edit share's row scope and geo limit now apply to edits. (#646)
- Security: Attachments (list, download, register, remove and the
  private file link) are limited to features the caller can see. (#646)
- Security: Derived layers and recipe previews return nothing to a
  reader whose share on an input is limited to some rows or an area.
  (#646)
- Security: The legacy /items/:id/features routes honour share geo
  limits and row scope. (#646)
- `POST /items/:id/ingest` and the legacy `/items/:id/features` routes
  now refuse multi-layer (v3) data layers with a 400 instead of
  rewriting them as v2. (#647)
- Writes through the legacy features routes no longer roll back a
  concurrent change to the item's metadata. (#647)
- A feature re-created after a delete no longer appears twice in feature
  lists and exports. (#648)
- A feature with no creation record no longer disappears from feature
  lists and exports while still showing on the map. (#648)
- Security: Anonymous markup ownership tokens are no longer returned by
  item reads, so other viewers cannot use them to edit or delete
  someone's markup. (#649)
- Security: Sync conflict details on a data layer are only returned to
  people who can edit the layer. (#649)
- Security: The public item endpoint applies the same per-layer map
  access as a signed-in viewer, so custom-access layers and their member
  lists are not shown to anonymous readers. (#649)
- Security: Tile, COG and point cloud downloads by signed-in users are
  marked private so shared caches do not serve them to others. (#651)
- Security: Feature-created notifications for a field deployment are
  sent only when the deployment really uses the layer and the sender can
  see it. (#651)
- API-key requests to tile, point cloud, analysis, forms, geocoding,
  scripts and OGC routes resolve the key once instead of twice. (#651)
- Security: Changing where an item with a stored credential connects
  (its URL, or a PostGIS Live host, port, database or role) now requires
  the item's owner or an org admin. (#652)
- Security: PostGIS Live layer SRIDs must be whole numbers. Other values
  are refused on save and on read. (#652)
- PostGIS Live picks up a changed host, port, database, role or password
  on the next request instead of after a restart. (#652)
- Security: Realm security (identity providers, MFA), SMTP, the
  notification queue and defaults, the housekeeping schedule, storage
  and orphan purge, feedback triage, and AGO connection changes are
  limited to admins of the operator organization. (#653)
- Security: Backup failure emails go to the operator organization set by
  `GRATIS_OPERATOR_ORG_ID`. (#653)
- Security: Disabling a user (admin Disable, housekeeping auto-disable,
  or Keycloak) revokes their API keys and pauses their scheduled
  scripts. Enabling the account does not bring the keys back. (#654)
- Security: Demoting a user takes effect on their API keys at once.
  (#654)
- Security: Name and email can no longer be changed with an API key, and
  a changed email must be verified again. (#654)
- Security: Admins cannot change, reset or delete a not-yet-signed-in
  user of another organization. (#654)
- Housekeeping disables and emails each user once instead of on every
  run, skips removed users, and runs one at a time. (#654)
- An SMTP change saved on one server reaches the others within 30
  seconds, without a restart. (#655)
- Backup failure emails can be muted and their template edited like
  other notifications. (#655)
- The feedback form's limit holds against many submissions sent at once.
  (#655)
- Security: Notification recipients must be plain email addresses; an
  address with a line break is refused before sending. (#655)
- Sent and failed notifications older than 180 days are deleted daily.
  Set `NOTIFICATIONS_RETENTION_DAYS` to keep them longer. (#655)
- Security: Revoking "share items" from a user now stops them sharing,
  making items org-wide or public, and creating or importing items as
  org-wide or public. (#656)
- Security: Items can only be shared with users and groups of the same
  organization, and only handed to a contributor or admin. (#656)
- Security: Changing the AI provider or endpoint requires the API key
  again. (#656)
- Members can open private groups they belong to. (#656)
- The nightly trash purge no longer tears down an item restored while it
  ran, and purged groups no longer leave shares behind. (#656)
- The capability override list shows only capabilities the portal
  enforces (publish and share). (#656)
- Security: The print renderer fetches third-party images, tiles and
  styles through portal-api's address-pinned fetch, so a DNS answer that
  changes between check and use cannot reach an internal host. (#657)
- Markup edits made just before the last editor leaves a shared markup
  session are saved instead of lost. (#658)
- Security: A presence heartbeat can only update the sender's own
  connection. A user whose access to a map is revoked is disconnected
  from its live presence at their next heartbeat. (#658)
- Security: Uploaded files, imagery, point clouds and feature
  attachments can only be attached by the user the upload was issued to,
  and are no longer deleted while another item or attachment still uses
  them. (#659)
- `portal-worker` no longer receives `PORTAL_SCRIPTS_ENABLED`; it never
  used it. (#660)
- Two people saving different fields of the same feature at the same
  moment no longer lose one of the edits. (#661)
- `NOTIFICATIONS_RETENTION_DAYS` now reaches portal-api on VPS and NAS
  installs. (#662)
- In-portal restore keeps maintenance on until it finishes, on every
  replica, including when the API stops mid-restore. (#663)
- A restore no longer turns its source backup into a failed run or sends
  a false "backup failed" notice. (#663)
- Backups and scheduled jobs pause while maintenance is on, and a
  restore refuses to start while a backup is running. (#663)
- Backup manifests record the release version and the applied database
  migrations. (#663)
- Restore refuses an archive whose database schema differs from the
  running portal's. Upgrade note: take a fresh backup right after
  upgrading; restore an older archive on the release that made it.
  (#663)
- Upgrade note: stop `portal-worker`, `script-runner` and
  `pointcloud-worker` before an in-portal restore. If a restore is
  interrupted, remove `/app/backups/.restore-in-progress` from the
  portal-api container after you verify the database. (#663)
- CI checks that `schema.prisma` matches the migration history, so a
  drifted schema is caught before a migration is generated from it.
  (#664)
- Saving a map, form, app, print template, theme or pick list that
  someone else saved after you opened it no longer overwrites their
  changes. You get a message to reload instead. (#666)
- Tile ETags are now SHA-256 based, so clients revalidate each tile once
  after the upgrade. (#667)
- An in-app backup restore now clears the tile cache. (#667)
- The NAS stack keeps tiles on a new `tile-cache` volume by default. Set
  `TILE_CACHE_DISK_MAX_BYTES=0` to turn it off. Upgrade note: Compose
  creates the volume on the next `up`; nothing to migrate. (#667)
- Security: `/metrics` needs a bearer token, does not exist when the
  token is unset, and is blocked at Caddy in both stacks. Scrape it on
  the internal docker network only. (#668)
- The web map names the fields it reads in its tile URLs (`include=`),
  so trimmed tiles still carry what the map styles, labels and filters
  need. (#669)
- Web maps no longer show duplicate labels for polygons and lines that
  cross tile edges on layers with label points turned on. (#670)

## [1.2.0] - 2026-11-05

### Added

- Dependabot patch and minor updates squash-merge after the CI and
  Security workflows pass. A grouped update merges only when every
  dependency in the group is patch or minor. Major updates stay open
  for review.
- CI checks SPDX license headers on tracked source files
  (`pnpm check:spdx`, `scripts/check-spdx.sh`). A file needs
  `SPDX-License-Identifier: AGPL-3.0-or-later` in its first 10
  lines. Prisma migrations stay exempt because editing an applied
  migration changes its checksum, and Next.js rewrites
  `next-env.d.ts`. Source files the header sweep had missed now
  carry the header.
- Admin **Updates** page. It compares this install with GitHub and
  tells an admin the backup and restart steps. It does not talk to
  Docker and it does not update the install itself. `UPDATE_CHECK=off`
  makes no outbound calls. Published images record `GG_VERSION`,
  `GIT_SHA`, and `REQUIRED_COMPOSE_REV`.
- Home NAS installs run the point-cloud worker when `GRATIS_ANALYSIS`
  is `on` (the default) and sleep it when set to `off`. Admin backups
  are stored on a volume that survives recreating the API container.
- Load showcase dashboards adds the public demo's storm-events
  dashboard, West Virginia water-quality dashboard, and Elkins in
  3D, with fresh ids per install (`sample:showcase-*`). The
  Randolph County bridges dashboard is not included: that file is
  the WVDOT service, which publishes no redistribution license.

### Fixed

- Browser ids no longer call `crypto.randomUUID` directly. On a NAS
  opened as `http://<lan-ip>`, that API is missing and Add layer,
  Add group, and drawing features failed before the request left the
  browser. They now use `clientUuid()` (`getRandomValues` fallback).
  The Add layer dialog also surfaces the server reason or HTTP status
  plus a request id when create fails.
- Home NAS installs grant the portal API's Keycloak service account
  the realm-management roles the Users page needs (`manage-users`
  and the sign-in settings roles). Keycloak starts with health
  checks enabled so that grant runs after the realm is up. A
  restart applies the roles on an install that already imported
  the realm, without deleting volumes. A fresh boot also creates
  a data layer as the admin user.
- Home NAS install. Keycloak mounts the generated boot volume at
  `/boot` as well as the realm-import path, so it can leave the
  waiting loop and become healthy. Silo is started as `/usr/bin/silo`
  after that volume exists (the image has no `minio` command, which
  exited 127, and it must not format storage with the default
  `minioadmin` password). Address detection keeps host addresses on
  the LAN and skips network addresses, broadcast addresses, and
  Docker or TrueNAS bridge addresses. When none is found, the
  bootstrap log tells you to set `GRATIS_BASE_URL` and does not
  publish a URL. `GRATIS_HTTP_PORT` at the top of
  `infra/docker-compose.nas.yml` is the web port on the NAS (use
  8085 when 8080 is taken). The printed address, Keycloak hostname,
  and sign-in redirects follow it. The bootstrap log says not to
  post it publicly. The admin password is printed only on first
  boot. Caddy 2.10 accepts one path on `handle`, so the generated
  Caddyfile uses named matchers and both the web UI and `/auth`
  answer. The web and Chromium services listen on port 3000 even
  though the shared env file sets `PORT` for the API. CI boots this
  stack and checks the web UI, Keycloak through Caddy, and an
  upload.
- QGIS OIDC loopback redirects require an explicit port separator so
  a malformed redirect cannot widen the allowlist.
- Live PostGIS connections are bounded and filter clauses are
  parameterized.

### Security

- Popup and attribution HTML is sanitized on save and render; the
  NextAuth session body no longer exposes the access token to page
  JavaScript.
- Remaining outbound server fetches (basemap probe, pyramid worker
  storage URLs) go through the SSRF-safe path.
- Map-icon delete is authorization-gated; Android backup rules and
  local-dev compose published ports are tightened.

## [1.1.0] - 2026-11-03

### Added

- Home NAS install. Paste `infra/docker-compose.nas.yml` into
  TrueNAS Install via YAML or Dockge. On first boot a bootstrap
  container writes random secrets, a Keycloak realm, and a Caddy
  config onto a volume, then prints the LAN address and the admin
  password in its logs. The default listens on port 8080 (and 8900
  for uploads), so the TrueNAS web UI can stay on 80/443 and no
  public domain or port forward is required. `docs/truenas.md` is
  the short guide. Optional Tailscale, Cloudflare Tunnel, and a
  public-domain mode are documented there. GitHub Actions publishes
  `ghcr.io/palavido-dev/gratis-gis/*` from `main` (`edge`) and from
  stable release tags. CI runs `infra/check-nas-compose.sh`.
- Map comments support `@username` mentions: create or reply emails
  the org member when they can view the map (notification type
  `comment_mentioned`, gated by `NOTIFICATIONS_ENABLED` and prefs).
  Cap 10 unique mentions per comment; self-mentions and unknown
  handles are skipped. Create/reply writes are rate-limited at
  30/min.
- Markup co-editing (presence Phase 2 thin vertical): signed-in
  author/editor peers merge the active drawing set over a Yjs
  WebSocket (`/api/realtime/drawings-ws`, 256 KiB frames) with
  debounced snapshot back to `item.data.drawings`. Anonymous markup
  stays REST last-write-wins. Defaults:
  [docs/research/presence-crdt-defaults-2026-11-03.md](./docs/research/presence-crdt-defaults-2026-11-03.md).

### Changed

- Analyze no-param shortcuts (Centroid, Convex hull, Bounding boxes,
  Dissolve, Vertices) share one manifest-driven dialog shell instead
  of five near-identical guide panels. Recipe POST paths are
  unchanged.
- Translation platform choice recorded as **Weblate** (not Crowdin
  or Tolgee). Community contributions stay git PRs against the
  TypeScript catalogs until a Weblate instance is stood up; see
  [CONTRIBUTING-TRANSLATIONS.md](./CONTRIBUTING-TRANSLATIONS.md).

### Fixed

- The image publish job marked every package step red because `gh api`
  re-encoded the slash in `gratis-gis/<image>`. `script-runner` waits
  on those jobs, so it never pushed and anonymous pulls were denied.
  The workflow now publishes `script-runner` with the same `edge` and
  `sha-*` tags and fails if any image is missing or not anonymously
  pullable.
- `.nvmrc` now selects Node 24, so `nvm use` picks a version that
  satisfies `engines.node` (`>=24.9.0`) and matches CI.
- A fresh `infra/.env.prod` from the example, or from the old
  `setup.sh`, did not set `CHROMIUM_TOKEN` or `SCRIPT_EXECUTOR_TOKEN`.
  Compose interpolates both even when printing and user scripts are
  unused, so the stack refused to start (`CHROMIUM_TOKEN is missing`
  when a Dockge env box is empty). `infra/bootstrap.sh` generates
  them, and `infra/deploy.sh` refuses to continue while they are
  missing or still `GENERATE`.

### Documentation

- `docs/truenas.md` for TrueNAS SCALE 25.10 and any Docker host.
  Deployment, upgrade, and infra notes point at it.

## [1.0.0] - 2026-10-31

First stable release. Semantic versioning now applies to the public
surface in [docs/VERSIONING.md](./docs/VERSIONING.md). Dedicated
store-listed Android / iOS apps remain post-1.0; the field PWA is the
supported field client.

### Added

- Map bottom-left area-scale square next to the distance scale bar:
  a dynamic 1 / 10 / 100 / 1000… acre (or hectare / m² / km² / mi² /
  ft²) reference that grows and shrinks with zoom. Click the square
  to cycle units; the linear scale bar follows metric vs imperial.
- Data-layer Analyze **Past runs** shelf lists your derived layers
  for the open layer, with **Re-run** (new private duplicate) and
  **Edit & re-run** (Analyze `?tool=` deep link when a guide exists).

### Security

- Public print render-token consumers
  (`POST /api/print/consume-render-token` and
  `POST /api/print/internal/load-job`) are rate-limited at 60
  requests per minute.
- Public STAC and OGC static landing docs (`/api/public/stac` +
  conformance + api; `/api/public/ogc` + conformance + api; Records
  catalog collection root) are rate-limited at 60 requests per
  minute.

### Documentation

- Soften derived-layer help: recipe is computed on every PostGIS
  read (featureLimit default 1k / ceiling 50k). Drop claims of a
  warehouse materialize table, Refresh / scheduled refresh, 5M-row
  ack, and ArcGIS streaming inputs. Align Buffer / Calculate /
  Filter / glossary / expression / attribute-table notes.
- Derived-layer and Buffer help note the Analyze Past runs shelf.
- Retarget Measure help: Viewer / Editor / map-builder tool with
  geodesic distance/area, optional ground (terrain) area, and
  pitch flatten while open. Drop fake Custom Web App widget
  config (MGRS/UTM, planar mode, snap-to-features).
- api.md notes the print render-token Nest budget.
- api.md notes the STAC/OGC landing-doc Nest budget.
- Align item-types / glossary / engineering derived-layers note with
  on-read PostGIS and basemap sources that actually ship.
- Status and versioning docs call v1.0.0: README, VERSIONING,
  UPGRADING, CONTRIBUTING, landing JSON-LD, CITATION.cff, and the
  mobile-field-app note that 1.0 does not require a Play Store build.

## [0.9.126] - 2026-10-30

### Added

- Data-layer Analyze guides open from a shareable deep link:
  `/items/<id>?tool=<id>&layer=<key>#data` (stable tool ids such as
  `buffer`, `centroid`, `convex-hull`).
- Map layer kebab offers Buffer / Centroids / Convex hull for
  `data-layer` sources; each opens the Analyze deep link in a new
  tab.

### Documentation

- Soften items/basemap.md: composed-map / Portal map is Phase 2 and
  not selectable; document style-url / tile-url / WMS (plus Probe /
  From service) as the shippable sources.

### Changed

- BasemapConfigSection chrome (source heading/hint, Probe / kind
  mode buttons, Probe/Probing, load-service errors) uses i18n
  catalogs (#162) under `basemapEditor`.
- Print template designer Parameters panel chrome (heading, empty
  hint, Add), Elements/Properties rail titles, and Remove text /
  Remove chip aria use i18n catalogs (#162) under `printTemplate`.
- npm minor/patch dependency sweep (NestJS 12.3.x, AWS SDK, lucide,
  terra-draw, maplibre-gl-lidar, deck.gl/maplibre, tooling patches).
  Majors (TypeScript 7, ESLint 10, DuckDB 2, Prisma 8 RC) and the
  pinned onnxruntime-web stay held.

## [0.9.125] - 2026-10-29

### Fixed

- Measure locks the map top-down immediately (and clamps maxPitch)
  while open, so pitched 3D can no longer foreshorten a ground-area
  sketch before the first vertex. Pitch restores on close.

### Security

- Public item thumbnail SVG (`GET /api/portal/items/:id/thumbnail.svg`)
  is rate-limited at 60 requests per minute.
- Public OSM presets catalog (`GET /api/public/osm/presets`) is
  rate-limited at 60 requests per minute.

## [0.9.124] - 2026-10-29

### Documentation

- Soften getting-started/what-is-gratisgis.md ArcGIS Online sameness
  claims. Front door now describes a familiar self-hosted portal niche
  and states we are not a drop-in clone (aligns with form / data-layer
  honesty).

### Fixed

- Map Measure flattens pitched 3D while the tool is open (and restores
  pitch on close) so a sketch that looks like it covers a parcel
  matches the geodesic / ground area readout and the scale bar.
  Slope surface remains the primary number when terrain is on;
  horizontal (deed) area stays listed underneath.
- Share Restrict-to-area dialog chrome uses i18n catalogs (#162)
  under `sharing.geoLimit`; Cancel/Save reuse common.*.
- Basemap editor chrome (Basemap source, Preview, No changes, save
  footer) uses i18n catalogs (#162); save footer reuses
  serviceEditors / common.save.
- Tool recipe-editor chrome (Start from a template, Selection cap,
  Parameters, Area of interest, Pipeline, Remove parameter/step)
  uses i18n catalogs (#162). Binding option enums stay English for a
  later slice.
- Form responses side panel chrome (Previous/Next submission, Close,
  Submitted by/at, Attachments empty states, repeat Entry labels)
  uses i18n catalogs (#162).

### Security

- Public basemap items list (`GET /api/public/items?type=basemap`)
  is rate-limited at 60 requests per minute.
- Public single-item GET (`GET /api/public/items/:id`) is
  rate-limited at 60 requests per minute.
- Public portal landing (`GET /api/public/landing`) is rate-limited
  at 60 requests per minute.
- Public Aardvark harvest documents
  (`GET /api/public/ogc/aardvark/:id.json`) are rate-limited at 60
  requests per minute.
- Public OGC Records single-item GETs (`/records/:id` and
  `/collections/catalog/items/:id`) are rate-limited at 60 requests
  per minute (same budget as the Records list).
- Public OGC Styles list and per-style / metadata GETs
  (`/api/public/ogc/styles`) are rate-limited at 60 requests per
  minute (list path scans every public data_layer).
- Public STAC collections landing (`GET /api/public/stac/collections`
  and `GET /collections/:id`) is rate-limited at 60 requests per
  minute (same budget as STAC items/search).

## [0.9.123] - 2026-10-29

### Fixed

- Map Measure area with 3D terrain: primary readout is **ground (slope)
  surface** from the DEM when terrain is on; horizontal geodesic area
  (parcel deed basis) stays listed underneath with perimeter. Pitched
  views still look larger than planimetric footprints — flatten pitch
  to compare with the scale bar.

## [0.9.122] - 2026-10-29

### Security

- Public DCAT `GET /api/public/catalog.json` is rate-limited at 60
  requests per minute.
- Public CSW (`GET /api/public/csw` GetCapabilities / GetRecords) is
  rate-limited at 60 requests per minute.
- Public layer `/filtered-extent` is rate-limited at 60 requests per
  minute.

### Documentation

- Data layer help no longer calls GratisGIS the "native equivalent"
  of an Esri feature service; summary and a short "What this is not"
  note describe PostGIS tables with OGC / public API surfaces, not
  ArcGIS FeatureServer drop-in parity.

### Fixed

- Print template designer chrome (Paper / Size / Orientation /
  Zoom aria, Type text…, Delete parameter, Save) uses i18n
  catalogs (#162).
- Folder detail chrome (Apply folder sharing, New subfolder, Add
  items, empty states, Apply sharing dialog actions) uses i18n
  catalogs (#162).
- Item detail chrome (Back to items, Sharing heading, form Open /
  Responses, print-template Open builder) uses i18n catalogs (#162).
- Map Measure pane no longer covers the ScaleControl. The geodesic
  area/distance math was already correct (prod check: a scale-bar
  width measures ~98.5 m against a 100 m bar); covering the bar made
  pitched 3D sketches look “way off” with no ground-truth visible.
  Pane sits above the scale bar, shows a raw m / m² secondary
  readout, and the hint points at the scale bar.
- `pointcloud-worker` image keeps Python after the Trivy pip strip.
  `micromamba remove pip` was pruning `python` and the PDAL/GDAL
  stack, so prod crash-looped with exit 127 (`python: not found`).
  Removal now uses `--force` and a build-time import check
  (SEC-trivy-workers follow-up).

## [0.9.121] - 2026-10-28

### Added

- Map **Measure** tool (distance and area) on the map toolbar, with
  live readout and clear; no separate web app required.
- Print this map: hover layout thumbnails and an on-screen preview
  step before PDF download.

### Fixed

- Elevation profile samples Web Mercator GeoTIFFs (EPSG:3857 /
  900913 / 102100) after geotiff v3 `getGeoKeys`; Profile and
  View From stay hidden unless the map has a terrain/DEM source.
- Print template PDFs no longer render blank (bare print-preview
  chrome, no nested html/body, zero Puppeteer margins).
- Markup “+ Add markup” contrast and map tool dialogs no longer
  cover MapLibre zoom controls.

### Security

- Bundled `pmtiles` binary forces
  `github.com/go-jose/go-jose/v4` to 4.1.6 (CVE-2026-116587 HIGH;
  RSA JWK parse DoS). Offline tile conversion does not parse
  attacker JWKs; the pin clears Trivy HIGH on portal-api /
  script-runner images (SEC-pmtiles-go-jose).
- Public layer `/features` and `/geojson` mirrors are rate-limited at 60 requests per minute (MVT tiles unchanged).
- Public layer `/aggregate` is rate-limited at 60 requests per minute.
- Public OGC Features collection catalogue (`GET /collections` and
  `GET /collections/:id`) is throttled at 60/min per IP (same as
  Public OGC Features items; global default is 300/min). Cuts
  anonymous catalogue scans without changing auth
  (SEC-ogc-features-collections-throttle).

### Changed

- Viewer and Feature Editor configure builders localize toolbar
  chrome (unsaved/saved, open runtime, Discard/Save, Add from map,
  clear reference map, remove target/layer/template) via
  `editorDetail` / `viewerDetail` catalogs in en/es/fr/de/pt-BR
  (#162 / R14-i18n-viewer-editor-detail-chrome).
- Landing What's new card links to a full `/whats-new` history page
  that scrolls every user-visible entry. Entries under a
  `## [X.Y.Z] - YYYY-MM-DD` banner in
  `apps/portal-web/content/changelog/user-visible.md` group by
  release; older undated-to-version notes stay under Earlier updates
  (0.9.120 is marked as the first banner).

### Documentation

- Form help no longer calls GratisGIS forms the "native equivalent" of Survey123; wording matches the XLSForm import / different designer reality.

## [0.9.120] - 2026-10-28

### Security

- Public OGC citation `.bib` / `.ris` / `.jsonld` downloads are rate-limited at 60 requests per minute (was only the global 300/min budget).
- Public `GET .../layers/:layerId/features-page` and
  `.../features-search` are throttled at 60/min per IP (same as
  Public OGC Records / Features items; global default is 300/min).
  Cuts anonymous attribute-table / search scans that can request
  up to 5000 rows per call without changing MVT tiles, ACL, or
  the limit clamp (SEC-public-features-page-throttle).
- Public `GET /api/items/:mapId/drawings` is throttled at 60/min
  per IP (same as Public comments list / OGC Records; global
  default is 300/min). Cuts anonymous drawing-set polling on
  public maps without changing create/update/delete write
  throttles at 30/min (SEC-drawings-list-throttle).
- Public STAC `GET .../collections/:id/items`, single-item lookup,
  and `GET`/`POST .../search` are throttled at 60/min per IP (same
  as Public OGC Records / Features items; global default is
  300/min). Cuts anonymous catalog scans that can request up to
  1000 items per call without changing auth or the limit clamp
  (SEC-stac-items-search-throttle).
- Public OGC Features `GET .../collections/:id/items` and
  `.../items/:featureId` are throttled at 60/min per IP (same as
  Public OGC Records list; global default is 300/min). Cuts
  anonymous collection scans that can request up to 10_000
  features per call without changing auth or the limit clamp
  (SEC-ogc-features-throttle).
- Public `GET /api/items/:itemId/comments` is throttled at 60/min
  per IP (same as Public OGC Records list; global default is
  300/min). Cuts anonymous comment-thread polling on public items
  without changing create/reply/resolve auth (SEC-comments-list-throttle).
- Public `POST /api/feedback` is throttled at 30/min per IP
  (same as anonymous drawings writes / tools run; global default
  is 300/min). Cuts anonymous screenshot-upload bandwidth burn
  without changing honeypot behaviour (SEC-feedback-post-throttle).
- Public `POST /api/tools/:id/run` is throttled at 30/min per IP
  (same as anonymous drawings writes; global default is 300/min).
  Cuts anonymous Overpass-backed tool abuse surface without
  changing auth behaviour (SEC-tools-run-throttle).
- Presence WebSocket (`/api/realtime/ws`) caps each inbound frame at
  64 KiB (`maxPayload` + application check). Cursor / heartbeat
  messages are tiny; the `ws` default of 100 MiB is refused
  (SEC-ws-frame-cap).
- portal-api JWT auth refuses soft-deleted users (`user.deletedAt`),
  matching the API-key path. Keycloak reconcile soft-deletes also
  invalidate the auth-sync principal cache (SEC-jwt-deletedAt).
- portal-api JWT auth allowlists Keycloak `azp` (authorized party)
  to `portal-web`, `field-app`, and `qgis-plugin` by default
  (override with `JWT_ALLOWED_AZP`). Keycloak omits `aud` on access
  tokens, so passport-jwt audience checking stays off
  (SEC-jwt-aud).
- Security workflow Trivy image matrix now builds and scans
  `pointcloud-worker` and `script-runner` (script-runner builds
  portal-api as its `PORTAL_API_IMAGE` base first) alongside
  portal-api / portal-web. Worker images drop unused `pip`,
  patch venv `setuptools`, and apt-upgrade / purge seed packages
  so HIGH/CRITICAL findings clear (SEC-trivy-workers).
- Public OGC Records list endpoints (`/records`, catalog
  `/collections/catalog/items`) cap in-memory `?bbox=` scans at
  5,000 rows (`MAX_RECORDS_BBOX_SCAN`) and throttle at 60/min per
  IP (global default is 300/min). item.bbox is JSON, not PostGIS,
  so numberMatched reflects the filtered slice of that scan
  (SEC-records-bbox-throttle).
- Ingest refuses zip archives whose central directory declares
  more than 100k entries or more than 10 GiB uncompressed before
  GDAL opens them via `/vsizip/` (same ceilings as tile zip
  extract; SEC-ingest-zip-budget).
- Expression `{{field}}` refs and ingest schema keys must match
  `[A-Za-z_][A-Za-z0-9_]*` (max 63). Filter / calculate-field SQL
  emitters refuse non-allowlisted names instead of quote-doubling
  alone. CSV / GDAL headers are slugified onto the same allowlist
  (SEC-expr-field-allowlist).
- Derived-layer save, preview, and GeoJSON read now require
  `canRead` on every pipeline `otherSource` (clip / erase /
  spatial-join / spatial-filter), not only the primary source
  chain. `extractDependencies` walks tool generators for those
  edges (SEC-otherSource-acl).

### Changed

- Feature Editor runtime toolbar, edit/measure panes, dialogs, and
  toasts go through `editorRuntime` catalogs (en/es/fr/de/pt-BR),
  reusing mapEditor / mapLayerPanel / common / featureEdit keys
  where wording matches (R13-i18n-editor-runtime-chrome / #162).
- Map settings View scope / Default extent / Search source
  descriptions, select options, geocoder kind suffixes, and
  collapsed summary labels go through en/es/fr/de/pt-BR catalogs
  (R13-i18n-map-settings-descriptions / #162).
- Map editor left-rail title uses the existing `mapLayerPanel.title`
  catalog entry instead of a hard-coded English string
  (R13-i18n-map-layers-panel-title / #162).
- Help: tool.md / derived-layer.md Analyze lists still match
  Contour / Group-by and the 30/min Public tools/run note; clarify
  Filter / Spatial filter / Spatial join / Calculate field stay
  builder-only (R12-tool-help-post-r11-honesty).
- Help: cross-link Data collection ↔ Data layer ↔ HTTP API for
  sync conflict **Re-apply** / **Dismiss** (Layer data panel);
  keep CRDT honesty on drawings
  (R12-sync-conflict-help-crosslink).
- PWA Install / Dismiss / iOS install-hint chrome goes through
  en/es/fr/de/pt-BR catalogs (R12-i18n-pwa-install-chrome / #162).
- Map editor right-rail title uses the existing `mapSettings.title`
  catalog entry instead of a hard-coded English string
  (R12-i18n-map-settings-title / #162).
- Field line/polygon vertex progress subtitle (count, tap Finish,
  need N more) goes through en/es/fr/de/pt-BR catalogs
  (R12-i18n-field-vertex-progress-chrome / #162).
- Field runtime Back / Cancel aria-labels and the empty
  editable-layers footer go through en/es/fr/de/pt-BR catalogs
  (R12-i18n-field-runtime-nav-chrome / #162).
- Analyze **Group by for this layer** opens one optional group
  key (or whole layer), one aggregate (`count` / `sum` / `avg`),
  and an output name, then creates a private PostGIS derived
  layer (`ST_Union` per group). Multi-key / multi-agg stay in
  Create → Derived layer. Same path as Create → Derived layer →
  Group by (R11-analyze-group-by-shortcut).
- Analyze **Contour for this layer** (point layers) opens
  numeric field, auto interval, and optional min/max controls
  and creates a private PostGIS derived layer of TIN iso-lines
  (`level` property; not iso-polygons). Manual level lists stay
  in Create → Derived layer. Same path as Create → Derived layer
  → Contour (R11-analyze-contour-shortcut).
- Help: add **Print template** item page; rewrite Print widget,
  print-templates overview / parameters / tokens so they match
  shipped `print_template` (paper canvas + elements + parameters,
  browser print) instead of unbuilt report/DOCX flows. Glossary
  and related links updated (R11-print-template-help-honesty).
- Field layers basemap chip, address-search Places/Searching,
  and related-records list chrome go through en/es/fr/de/pt-BR
  catalogs (R11-i18n-field-layers-search-chrome / #162).
- Field offline panel + download dialog chrome (map detail
  pickers, basemap unavailable warning, storage gauge /
  Make persistent / Clear tiles, download titles, Close/Cancel)
  goes through en/es/fr/de/pt-BR catalogs
  (R11-i18n-field-offline-panel-dialog / #162).
- Field feature-sheet chrome (Back to list, Collapse/Expand,
  Edit/Copy labels and titles, item count, unnamed/empty/
  no-attributes) goes through en/es/fr/de/pt-BR catalogs
  (R11-i18n-field-feature-sheet-chrome / #162).
- Analyze **Random sample for this layer** creates a private
  PostGIS derived layer that keeps a deterministic percentage or
  count subset (md5(global_id||seed); max count 100,000) with a
  client-side reshuffle control. Same path as Create → Derived
  layer → Random sample (R10-analyze-random-sample-shortcut).
- Recipe OSM overlay / relational / reverse-geocode outputs set
  `truncated` from the real Overpass (and nearest-N) caps instead
  of hardcoding `false`. OsmService.resolve reports the pre-slice
  feature count so clients can tell when a soft maxFeatures cut
  the list (R10-recipe-overpass-truncated-honesty).
- Analyze **Top N for this layer** creates a private PostGIS
  derived layer that keeps the N rows with the highest or lowest
  numeric field value (NULLs last; max N 100,000). Same path as
  Create → Derived layer → Top N (R10-analyze-top-n-shortcut).
- Analyze **Fishnet for this layer** (polygon layers) creates a
  private PostGIS derived layer via `ST_SquareGrid` with cell size,
  unit, and polygons|lines. UI/help note the ~1e6 cell save-time
  cap. Same path as Create → Derived layer → Fishnet
  (R10-analyze-fishnet-shortcut).
- Analyze **Nearest neighbor for this layer** creates a private
  PostGIS derived layer that adds `nearest_distance_m` (same-layer
  geography self-join). UI and help state O(N²) cost and single-row
  NULL. Same path as Create → Derived layer → Nearest neighbor
  (R10-analyze-nearest-neighbor-shortcut).
- New **Data collection** item help (`help/items/data-collection`):
  deployment contents (map + editable layers + forms), QR / link
  handoff, Download / Refresh offline, sync queue + conflict pointer
  to Data layer, and an honest Not Field Maps / Not Survey123 line.
  Linked from item-types, Map, Form, and Data layer help
  (R10-data-collection-help-honesty).
- Field PWA offline / GPS / related chrome (Download for offline /
  Refresh offline cache, locate-me labels, Enable location / Update
  Point, Save feature / Save changes, Layer visibility, related-record
  waiting-to-sync hints, queue badge titles) goes through
  `fieldRuntime.*` / `fieldGps.*` / `fieldOffline.*` catalogs
  (en / es / fr / de / pt-BR)
  (R10-i18n-field-offline-gps-chrome / #162).
- Field PWA collect chrome (Add / Vertex at GPS or center, Undo /
  Finish, nothing-to-collect hint, Remove from device, map aria
  labels, offline Pick lists breakdown) goes through
  `fieldRuntime.*` catalogs (en / es / fr / de / pt-BR)
  (R9-i18n-field-collect-chrome / #162). Offline progress codes
  stay on `offlineMessage`.
- Derived layer item help lists the full analysis step catalog
  (matching the tool registry / builder) and the Analyze guided
  shortcuts that ship today, with links into analysis help
  (R9-derived-layer-catalog-honesty).
- Analysis help for **Top N**, **Random sample**, and **Nearest
  neighbor** documents the shipped generators (numeric field + N
  + asc|desc; percentage|count + stable seed; no-param
  `nearest_distance_m` same-layer O(N²) honesty). Pages:
  `analysis/top-n`, `analysis/random-sample`,
  `analysis/nearest-neighbor` (R9-sampling-nn-help-honesty).
- Spatial filter help (`analysis/spatial-filter`) documents the
  shipped predicates (intersects / within / contains / touches /
  near + meters), otherSource data-layer (or recipe inline
  geometry), and that left rows pass through with no attribute
  join. Spatial-join help cross-links the new page
  (R9-spatial-filter-help-honesty).
- Filter help (`analysis/filter`) matches the shared expression
  dialect: examples use `{{field}}` refs, cross-link the
  expression-language reference, and drop bare SQL column-name
  cosplay (R9-filter-help-honesty).
- Point cloud help (`items/point-cloud`) and the item-types
  one-liner document size-aware streaming tiers (default / huge /
  ultra), move-deferred rebuilds, and that this is a density
  tradeoff — not Potree or Tile3D. The item viewer shows a muted
  note when huge or ultra engages. Leaves #183 open
  (R8-point-cloud-streaming-honesty).
- Analyze query-builder chrome (Fields / Filters / Geometry /
  Group by / Sort / Limit and filter operators) goes through
  locale catalogs (en / es / fr / de / pt-BR)
  (R8-i18n-analyze-query-builder / #162). SQL snippets stay as-is.
- Calculate help and expression-language reference drop fake
  geometry helpers (`area_m2`, `centroid_*`, …). Document
  Calculate field (`{{field}}` expressions) vs Calculate geometry
  (length / perimeter / area + unit + fieldName)
  (R8-calculate-help-honesty).
- Group by help (`analysis/group-by`) matches the aggregate
  generator: groupBy + count/sum/avg/min/max/first, geometry
  always `ST_Union` per group. Drop / bbox / convex-hull / first /
  last / collect_into_array claims removed; dissolve help
  cross-link updated (R8-groupby-help-honesty).
- Spatial join help (`analysis/spatial-join`) matches the
  generator: predicates within / intersects / nearest, attribute
  strategies count / first (with attrsToKeep), default prefix
  `joined_`. Contains, Within distance, and one-to-many / cartesian
  joins are not options (R8-spatial-join-help-honesty).
- Tool recipe editor OSM overlay AOI hint drops the "wave 2"
  promise; copy matches the runner (drawn AOIs for everyone;
  layer / selection AOIs need sign-in). Matching bbox errors
  no longer claim unsupported kinds (R7-recipe-aoi-honesty).
- CONTRIBUTING and the autonomy PLAYBOOK require documentation
  (help, CHANGELOG, What's new when user-visible, QUEUE for
  autonomy items) in the **same PR / commits** as the code —
  continuous updates, not docs follow-ups
  (docs-every-commit).
- Analyze Erase / Centroid guides go through locale catalogs
  (en / es / fr / de / pt-BR), matching Buffer / Clip
  (R7-i18n-erase-centroid-guides / #162).
- Contour help (`analysis/contour`) matches the TIN iso-line
  generator: numeric field + auto/manual levels, line output
  with a `level` property. Iso-polygons, smoothing, and
  per-band aggregates are not options
  (R7-contour-help-honesty).
- Fishnet help (`analysis/fishnet`) matches the shipped
  generator: square `ST_SquareGrid` over a polygon source,
  cellSize / unit / polygons|lines only, `cell_row` /
  `cell_col` output. Hex, separate extent pickers, and
  clip-polygon controls are not options
  (R7-fishnet-help-honesty).
- Dissolve help (`analysis/dissolve`) matches the no-param
  PostGIS `ST_Union` generator: one combined feature, attributes
  dropped. Key-field / aggregate dissolve stays on group-by with
  geometry strategy dissolve (R7-dissolve-help-honesty).
- Tool recipe editor Output sink lists only Selection and OSM
  features on map (what the runner supports). Removed the
  disabled "Derived layer / Data layer — coming soon" options;
  copy points authors at creating a derived_layer item or
  Analyze Buffer / Clip / Erase / Centroid instead
  (R6-recipe-sink-honesty).
- Print help lists text, arrow, and circle markup on the sheet
  (not only pins / lines / polygons), matching what
  `syncDrawings` paints into the PDF (R6-print-markup-kinds-help).
- Field PWA Add-feature sheet and More-menu status chrome
  (Connection / Last cached / Storage / Online states) go through
  `fieldRuntime.*` catalogs (en / es / fr / de / pt-BR)
  (R6-i18n-field-status-chrome / #162). Offline download progress
  codes stay on `offlineMessage`.
- Analyze Buffer / Clip guides and Analyze panel chrome (boot
  steps, Builder/SQL toggle, starters, Run / Save as layer) go
  through locale catalogs (en / es / fr / de / pt-BR)
  (R6-i18n-analyze-guides / #162). SQL snippets stay as-is.

### Added

- Analyze **Calculate geometry for this layer** guide creates a
  single-step `derived_layer` calculate-geometry recipe via
  `POST /api/portal/items` (length / perimeter / area + unit +
  field name on PostGIS geography). Help `analysis/calculate`
  documents the Analyze entry point. Locale catalogs for the
  guide chrome (en / es / fr / de / pt-BR)
  (R9-analyze-calculate-geometry-shortcut).
- Analyze **Vertices for this layer** guide creates a single-step
  `derived_layer` vertices recipe via `POST /api/portal/items`,
  reusing PostGIS `ST_DumpPoints` (adds `vertex_index`; row count
  can explode; MULTI* parts dump together). Help page
  `analysis/vertices` documents the Analyze entry point. Locale
  catalogs for the guide chrome (en / es / fr / de / pt-BR)
  (R9-analyze-vertices-shortcut).
- Analyze **Bounding boxes for this layer** guide creates a
  single-step `derived_layer` bbox recipe via
  `POST /api/portal/items`, reusing PostGIS `ST_Envelope` per
  feature (attributes kept; not one envelope for the whole
  layer). Help page `analysis/bbox` documents the Analyze entry
  point. Locale catalogs for the guide chrome
  (en / es / fr / de / pt-BR) (R9-analyze-bbox-shortcut).
- Analyze **Densify this layer** guide creates a single-step
  `derived_layer` densify recipe via `POST /api/portal/items`,
  reusing PostGIS `ST_Segmentize` on geography with a
  meter-honest max segment length (min 1 m, soft max 100 km).
  Help page `analysis/densify` documents the Analyze entry
  point. Locale catalogs for the guide chrome
  (en / es / fr / de / pt-BR) (R8-analyze-densify-shortcut).
- Analyze **Convex hulls for this layer** guide creates a
  single-step `derived_layer` convex-hull recipe via
  `POST /api/portal/items`, reusing PostGIS `ST_ConvexHull`
  per feature (attributes kept; not one hull for the whole
  layer). Help page `analysis/convex-hull` documents the Analyze
  entry point. Locale catalogs for the guide chrome
  (en / es / fr / de / pt-BR) (R8-analyze-convex-hull-shortcut).
- Analyze **Simplify this layer** guide creates a single-step
  `derived_layer` simplify recipe via `POST /api/portal/items`,
  reusing PostGIS `ST_Simplify` with meter-honest tolerance
  (Douglas–Peucker; not topology-preserving). Help page
  `analysis/simplify` documents the Analyze entry point. Locale
  catalogs for the guide chrome (en / es / fr / de / pt-BR)
  (R7-analyze-simplify-shortcut).
- Analyze **Dissolve this layer** guide creates a single-step
  `derived_layer` dissolve recipe via `POST /api/portal/items`,
  reusing the no-param PostGIS `ST_Union` tool (attributes
  dropped). Help documents the Analyze entry point; keyed
  dissolve stays on group-by. Locale catalogs for the guide
  chrome (en / es / fr / de / pt-BR)
  (R7-analyze-dissolve-shortcut).
- portal-mcp `search_catalog` read tool over the public OGC
  Records catalog
  (`GET /api/public/ogc/collections/catalog/items`). Filters
  `q` / `type` / optional WGS84 `bbox`; caps limit at 100
  (default 25) and bbox area at 100 square degrees. No token
  required; private items still need `list_items`
  (R6-mcp-search-catalog).
- Analyze **Centroids for this layer** guide creates a single-step
  `derived_layer` centroid recipe via `POST /api/portal/items`,
  reusing the existing PostGIS `ST_Centroid` tool. Help page
  `analysis/centroid` documents the Analyze entry point.
  Geometric centroid only (not pole of inaccessibility). Labeled
  as a server derived-layer job; mirrors Buffer
  (R6-analyze-centroid-shortcut).
- Analyze **Erase this layer** guide creates a single-step
  `derived_layer` erase recipe (mask data_layer) via
  `POST /api/portal/items`, reusing the existing PostGIS erase
  tool. Help page `analysis/erase`. Labeled as a server
  derived-layer job; mirrors Clip (R6-analyze-erase-shortcut).
- Layer data panel **Dismiss** for syncConflicts (and optional clear
  after a successful re-apply): `DELETE
  /items/:id/layers/:layerId/sync-conflicts/:conflictId` drops one
  artifact by id for editors (R6-sync-conflict-dismiss).
- ArcGIS service items gain **Copy selected layers to data layer**
  (`POST /items/:id/copy-to-data-layer`), reusing hosted-fs
  FeatureServer pagination (`outSR=4326`, page 2000) with a
  50,000-feature hard cap. MapServer URLs need a FeatureServer
  twin. The live pointer item is unchanged; map Add Layer
  footnote drops "(coming next)" (R5-arcgis-pull-to-local).
- v3 data layer **Import features** stages File Geodatabase
  (`.gdb` / `.gdb.zip`) via `POST /ingest/stage`, prompts for a
  source layer when the archive is multi-layer, and enqueues
  `import-jobs` with `stagingId` + `sourceLayerName` (same dialect
  as the create wizard). `spatial-import` no longer claims GDAL is
  unwired; help + feature-services docs match
  (R5-gdb-editor-server-ingest).
- Android field queue offers guided **Re-apply** / Recreate on
  rejected conflict rows (parked `conflictCurrentJson`), mirroring
  the portal-web SyncConflictsPanel path: PATCH / DELETE with a live
  `baseObservationId`, or POST recreate when the feature is gone;
  confirm required; queue row clears only after 2xx
  (R5-android-conflict-reapply).
- Connected service, ArcGIS service, and OGC service editor chrome
  (Connection / Probe / selection counts / Unsaved changes / Save)
  goes through the locale catalogs (en / es / fr / de / pt-BR)
  (R5-i18n-service-editors / #162). Upstream probe error payloads
  stay as returned. No Weblate or RTL.
- Analyze **Clip this layer** guide creates a single-step
  `derived_layer` clip recipe (cookie-cutter data_layer) via
  `POST /api/portal/items`, reusing the existing PostGIS clip
  tool. Labeled as a server derived-layer job; mirrors the Buffer
  Analyze guide (R5-analyze-clip-shortcut).
- Help for browsing public rasters from QGIS 3.42+ via
  `/api/public/stac`, plus honest OGC API Features notes: CQL2 is
  not a v1 promise, and `sortby` stays a deliberate 400 until
  `ORDER BY` exists (R5-stac-ogc-help-honesty).
- Form designer paired-layer sharing notice strings go through the
  locale catalogs (en / es / fr / de / pt-BR), so the dual-ACL
  reminder above the canvas follows the user's language choice
  (R4-i18n-string-sweep-4 / #162). Actions row, import warnings,
  and expression builder were already extracted; this closes the
  remaining form-chrome gap without Weblate or RTL.
- Android field offline refresh pulls layer changes via
  `GET .../layers/:layerId/delta?since=N` when a per-layer
  `syncVersion` cursor is stored on `LayerEntity`, mirroring the
  portal-web path from #350. First download still uses full GeoJSON
  and seeds the cursor; a broken or unknown cursor falls back to a
  full pull once (R4-android-field-delta).
- Analyze **Buffer this layer** guide creates a single-step
  `derived_layer` buffer recipe (fixed distance + unit) via
  `POST /api/portal/items`, reusing the existing PostGIS buffer
  tool. Labeled as a server derived-layer job; DuckDB-WASM Analyze
  still refuses meter buffers without PROJ rather than lying in the
  browser (R4-analyze-buffer-derived). Not gated on
  `ANALYSIS_TIERS=server-heavy`; not an offline path.
- PostGIS connect wizard shows a capped geometry-table preview
  after Test connection (name, geometry kind, SRID, planner row
  estimate); Save still registers every geometry table in the
  default schema. Help for live PostGIS now documents shipped
  SRID reprojection and the layer-panel Filter tab instead of
  Phase 1.5 placeholders (R4-postgis-help-schema-browser / #158).
- Field offline push dry-runs feature updates and deletes with
  `checkOnly=true` before the real write, so schema refusals and
  optimistic-concurrency 409s park the queue row without transferring
  the edit. Inserts still go straight to POST (no create dry-run on
  the API). portal-web in-app drain and service worker stay in
  lockstep; Android QueueDrain mirrors the same check-then-write
  (R4-offline-checkonly; pairs with #329 / #350).
- Markup panel **GeoJSON** download builds a FeatureCollection from
  the already-loaded drawing set (kind / label / note / color + set
  provenance) and triggers a browser save; available to any viewer
  who can see the set (R4-drawings-geojson-export / #154).
- portal-mcp `query_osm` read tool over `GET /api/osm/query`
  (thin facade on OsmService / Overpass). Requires a bbox;
  caps area at 1 square degree and features at 5000 (default
  1000); supports iD presets or relational near-queries; safe
  with a read-only API key (R3-mcp-query-osm / #161).
- Layer data panel SyncConflicts list can re-apply the losing-side
  edit (confirm compares losing vs current; PATCH with live
  `baseObservationId`, DELETE for delete conflicts, POST recreate
  when the feature is gone). Gated on `canEdit`; artifacts stay after
  success until a dismiss API exists (R3-sync-conflict-reapply /
  #339 follow-up).
- Help article for the dashboard Filter widget (category
  cross-filter against charts, maps, and tables).
- Anonymous markup on public maps when `allowAnonymousDrawings` is
  enabled (default off): logged-out visitors get a cookie session
  and can create/edit/delete their own drawing sets; promote stays
  signed-in only; anon writes are rate-limited (~30/min)
  (R3-anonymous-markup / #154).
- Field PWA offline refresh pulls layer changes via
  `GET .../layers/:layerId/delta?since=N` when a local syncVersion
  cursor exists, instead of re-downloading full GeoJSON every time
  (R3-field-delta-sync; server contract from #328). First download
  still uses GeoJSON and seeds the cursor.
- Tile-layer editor error, progress, status, and retry strings are
  wired through the locale catalogs (en / es / fr / de / pt-BR)
  (#162 follow-up).
- Form designer up/down controls on each question row so authors can
  reorder on touch devices where HTML5 drag-and-drop does not work
  (desktop grip handle unchanged).
- Bounded i18n chrome sweep (#162): route error boundary, form
  submission receipts, and the 3D terrain loading chip now use the
  locale catalogs (en / es / fr / de / pt-BR). Weblate hosting stays
  needs-maintainer.
- Citation export for public items: BibTeX, RIS, and Schema.org
  Dataset JSON-LD at `/api/public/ogc/citation/{id}.{bib|ris|jsonld}`,
  plus a Cite menu on the item Metadata tab (#116 follow-up).
- Presence Phase 1.5: Nest WebSocket transport for live cursors with
  HTTP heartbeat fallback. Ticket mint over the BFF keeps session
  JWTs off the WS URL (#156).
- Landing-page What's new and help catch-up for the Oct 27 autonomy
  ships (markup/print/promote, feature-anchored comments, zonal
  stats, sync conflicts, MetaSearch Records + DCAT themes, MCP write
  tools). Autonomy playbook and CONTRIBUTING now require help +
  What's new with user-facing PRs.
- Map markup text, arrow, and circle tools (terra-draw circle mode;
  arrow tip + text symbol layers on the drawings overlay) (#154).
- portal-mcp Phase 2 write tools: `run_tool` and
  `create_data_layer_from_geojson` (thin facades over existing
  `/api/tools/:id/run` and `/api/items` + layer feature append). Needs
  a non-read-only API key (#161).
- Layer data panel lists recent `syncConflicts` artifacts (losing-side
  edits from optimistic-concurrency 409s) so field crews can review
  them after sync (#329 follow-up).
- Map print/PDF includes visible markup drawing sets (pins, lines,
  polygons) from the bound map, honoring saved per-set visibility
  (#159 Phase 3).
- Research note on maplibre-gl-lidar incremental per-node
  append/evict for huge COPC clouds (`docs/research/maplibre-gl-lidar-incremental-append-2026-10-27.md`);
  mitigations already shipped under #183 stay; issue stays open.
- Terrain analysis panel strings (contours, steepness, zonal
  statistics) extracted into the i18n catalogs (#162).
- Zonal statistics analysis job: summarize a raster COG inside
  polygon zones (mean / min / max / sum / count) into a new data
  layer, with a guided control on elevation layer pages when the
  server-heavy analysis tier is enabled.
- Item detail responses include a server-computed `meta.ui` block
  (suggested map layers, downloads, thumbnail, landing path) so
  portal-web, QGIS, and MCP share one presentation contract
  (`docs/meta-ui.md`).
- Curated Aardvark / DCAT themes (21-value `dcat_theme_sm`) on item
  create/edit, split from free-form keywords in OGC Records and the
  public catalog, plus `GET /api/public/ogc/aardvark/{id}.json` for
  GeoBlacklight / OpenGeoMetadata harvest (#116).
- Map comments Phase 2: threads can anchor to a selected feature or
  markup sketch; open feature/drawing threads paint as pins on the
  map and open the comments panel on click (#155).
- Map markup Phase 1.5: pin / line / polygon tools via terra-draw,
  overlay rendering for lines and polygons, and **Promote** which
  copies a drawing set into a private data_layer (splitting mixed
  geometries into sublayers) and adds it to the map when the viewer
  can edit (#154).
- OGC API Records mounts at `/api/public/ogc/collections/catalog` with
  `itemType=record` so QGIS MetaSearch can discover the public
  catalogue. `/records` stays as an alias; conformance declares
  `searchable-catalog`. Data-layer records include a `FILE:GEO`
  GeoJSON enclosure for MetaSearch Add Data (#116).
- v3 data layers carry a monotonic `syncVersion` bumped on accepted
  feature write batches, and `GET /api/items/:id/layers/:layerId/delta?since=N`
  returns observation-log changes (including deletes) under the same
  share geo and row-scope limits as feature reads, for O(changes)
  field / QGIS sync.
- Feature PATCH/DELETE accept `checkOnly` to validate
  `baseObservationId` and schema without writing. Optimistic-concurrency
  409 responses include the losing-side edit and persist a capped
  `syncConflicts` artifact on the layer for later review.

### Changed

- portal-mcp documents and prefers portal API keys (`ggk_...` from
  Profile / API keys) for `GRATIS_GIS_TOKEN`; warns when the value
  looks like a session JWT and reminds on 401/403 (#219 / #161).
- portal-web uses maplibre-gl-lidar ^0.21.0 and drops the local
  MapLibreOverlay patch (upstream opengeos/maplibre-gl-lidar#93).
  Size-aware streaming tiers and move-deferred rebuilds for #183
  stay; the issue stays open for real per-node append / SSE.

## [0.9.119] - 2026-10-27

### Fixed

- Production Postgres stays on PostGIS 17 / the `/var/lib/postgresql/data` volume mount. Deploying v0.9.118's PostGIS 18 image against an existing PG17 volume left postgres unhealthy; dump/restore is still required before any future PG18 cutover (#306).

## [0.9.118] - 2026-10-27

### Added

- CSV smart upload detects coordinate pairs, matches US states / counties / ZCTAs to boundaries, and can geocode address columns through the portal's own Nominatim (#160).
- Portal UI strings across admin, map editor, forms, help, and related chrome are wired for en / es / fr / de / pt-BR catalogs (#162). Locale switcher and community translation workflow remain follow-ups.
- Shared Radix Dialog primitive migration for hand-rolled modals, plus `useToast` beside the existing sonner toast helper (#173).
- Point-cloud streaming uses shared default / huge / ultra tiers on both the item viewer and map overlays, and defers deck.gl rebuilds until pan/zoom settle (#183).

### Changed

- Dependencies and stack bumps landed via the clean-slate integration, including Next.js, NestJS, MapLibre, and related packages.
- Production Postgres path tracks the PostGIS 18 line used by the compose stack.

### Fixed

- GDAL opens from user uploads are restricted to an allowlisted driver set (#234).
- Remaining raw slate/amber palette call sites in portal-web and `@gratis-gis/ui` now use semantic tokens (#173).

## [0.9.117] - 2026-10-03

### Changed

- Dependencies are current through the open Dependabot set. That includes NestJS 12, React 19, Tailwind CSS 4, Zod 4, and the Go 1.27 toolchain used to build pmtiles. The portal now runs on Node 24.9 or newer, which matches the production images.

### Fixed

- The Sign-in admin page loads identity providers. The portal admin service account now receives `view-identity-providers` and `manage-identity-providers`; `manage-realm` does not include them, which is why the page returned 502. A failed load shows one sentence and hides the authenticator switch instead of the raw error JSON.
- Housekeeping no longer fails when a map's basemap is a built-in style name such as `positron`. That name was sent to Postgres as an item id.

## [0.9.116] - 2026-10-03

### Added

- A contributor can describe a layer, a map, a form, or an app, by typing or with the browser microphone, and the portal creates it. Existing layers the caller can already read may be reused. The assistant stays limited to items that caller can open.
- A signed-in reader can ask a question about a layer they can already open. The model sees attribute text from a bounded sample of rows.
- Form owners and organization admins can download a letter-size PDF receipt of one submission from the form's Responses tab.
- A tool recipe can be arranged as a single chain on a canvas. The runner still executes that one linear order.
- A CSV with an address column, and no coordinates, can be geocoded through the portal's own Nominatim. The first 200 rows are sent. The public Nominatim service is not used for this lookup.
- An organization admin can add one OpenID Connect sign-in method and require an authenticator without opening Keycloak.

### Changed

- Dashboards and other custom apps reflow on a phone. Indicators that share a row sit two across, and maps, charts, and tables take the full width and scroll. Map and builder side panels collapse to icon rails. The items filter opens as a sheet that stays on the screen.
- Help articles render their figures and links. The getting-started articles include figures for the new-item wizard, the map builder, the form designer, and CSV upload.

### Fixed

- `/health` runs `SELECT 1` and returns 503 when Postgres does not answer.

## [0.9.115] - 2026-10-03

### Added

- An organization admin can turn on an assistant that drafts item
  text. The choices are OpenAI, Anthropic, xAI, or any
  OpenAI-compatible endpoint, including a local one. It stays off
  until an admin saves a key. The key is encrypted at rest and is
  never sent back to the browser. A draft is built from the item's
  title, description, and field names, and only when the caller can
  already read that item.

### Changed

- The portal chrome is a cool chart sheet: light gray page, dark
  ink, and a deep chart blue, in light and dark. The frame is meant
  to sit behind the map.
- The public Why page is gone. A visit to `/why` redirects home.
- Admin user lists and group membership reads stay inside the
  caller's organization.
- Portal images run Node.js 24.21.0, the current 24 LTS line.
  Dependabot will keep proposing patch and minor updates on that
  line and will leave Node major bumps alone.
- JavaScript dependencies moved forward inside their current major
  versions, including NestJS 11.2.7, Prisma 7.10, and Next.js 16.3.8.

### Fixed

- A service probe no longer reads an upstream body of unlimited
  size. A body over 8 MB is refused before it is parsed.
- The development Postgres image builds again, and the Prisma 7
  seed runs.

## [0.9.114] - 2026-09-14

### Added

- Feature edits can now refuse to overwrite somebody else's work.
  Every feature read carries an `_observation_id`, and a `PATCH` or
  `DELETE` that sends it back as `baseObservationId` is refused with a
  409 (and the feature as it is now) when another edit landed in
  between. Without it the behaviour is unchanged. Built for the native
  field client, whose queued edits can be hours old by the time they
  sync.

- Forms record which version of the form engine they need
  (`requiredEngineVersion`, stamped on save), so a client carrying an
  older engine can decline to evaluate a form it would get wrong.

- The form and sync logic the portal and the web field runtime share
  is now also built as one dependency-free JavaScript bundle
  (`packages/field-engine`) for embedding in native clients, and the
  Android field client that embeds it has started in
  `clients/android`. Neither is part of a portal deployment.

### Changed

- The `field-app` Keycloak client now accepts only its native redirect
  scheme; the portal-wide web redirect it shipped with was never
  needed. The realm's offline session idle timeout is pinned to 30
  days rather than inherited as a default. Both are reconciled onto a
  live realm by `deploy.sh`.

## [0.9.113] - 2026-09-13

### Fixed

- Maps showed a basemap but no data. Since 0.9.110 every vector and
  GeoJSON layer in the portal rendered nothing: MapLibre 6 ships a
  worker that imports a second file, the build shipped the worker on
  its own, and the worker died on its missing import before it could
  parse a single tile. Nothing reported it, because raster tiles decode
  without the worker, so the map still panned and zoomed normally.
  Both files are now served together, the build fails if a future
  MapLibre release adds another one, and the app logs a named error if
  the worker is ever unreachable again.

- One broken layer no longer takes a whole map down with it. A saved
  tile layer missing its URL threw inside MapLibre's render loop on
  every frame, which stopped every other layer on that map from
  loading. Such a layer is now skipped, with a console warning naming
  the item, and the rest of the map draws.

- Viewer apps stopped covering a map's own layer with a recoloured
  copy of itself. A viewer target that the referenced map already
  draws now reuses that layer and keeps the author's styling, instead
  of stacking a purple duplicate on top. Editors are unchanged.

- `pnpm dev` works from a fresh clone again. The MCP server's absent
  token no longer aborts the whole dev run, and the workspace packages
  are built before the dev servers start. CI now runs `pnpm dev` from
  a clean checkout so this cannot regress unnoticed.

## [0.9.112] - 2026-09-10

### Fixed

- Finishes the deployment fix started in 0.9.111. Debian bullseye's
  packages have been moved to the archive now that it is end of life,
  so the database image is built from there.

## [0.9.111] - 2026-09-10

### Fixed

- Deployments were failing while building the database image, because
  Debian bullseye reached end of life and its security metadata
  expired. Nothing about the running system was affected; new
  deployments simply could not be built until now.

## [0.9.110] - 2026-09-10

### Fixed

- **A portal served over plain http could not be signed into.** Every
  request bounced to the sign-in page, sign-in succeeded, and the next
  request bounced again, with no error shown anywhere. The session
  cookie was written under the hardened `__Secure-` name while the
  route guard looked for the plain one, so it never found a session.
  Deployments behind https, including the public demo, were unaffected
  and their cookies do not change.
- Attribution text on a basemap item is sanitized when it is saved and
  again when it is drawn, so markup pasted into that field can no
  longer run as script for anyone opening a map that uses the basemap.
  Attribution links keep working. This also covers attribution
  discovered from a remote WMS, WMTS or ArcGIS service and read out of
  an uploaded PMTiles header.
- Offline sync messages are stored as codes rather than English
  sentences, so a queued edit that failed on one device reads correctly
  in the reader's own language, including in the admin field queue
  view. Text already on a device is preserved and shown as it was.
- Field collectors are no longer asked to fill in the columns the
  server stamps.
- Removing a deployment from a device now clears its cached map tiles
  from every place that offers the action.

### Changed

- The map engine moves to MapLibre GL JS 6.8.0, which closes a
  critical cross-site scripting advisory in the version we shipped.
- Unsynced offline work belongs to the account that captured it.
  Signing in as a different person on a shared device no longer drains
  someone else's edits under the new account; the portal says what is
  on the device and asks whether to keep or remove it.
- The four non-English catalogues are complete again, so nothing falls
  back to English.

### Internal

- deck.gl moves to 9.4.0 and the LiDAR overlay to `@deck.gl/maplibre`,
  which is the only build compatible with MapLibre 6. Offered upstream
  as opengeos/maplibre-gl-lidar#93 so the local patch can be dropped.
- Dependency floors that were pinning their own advisories are raised:
  `next`, `sharp`, `js-yaml`, `multer`, and the pmtiles `grpc` and
  `x/net` pins in the API image. `extract-zip`, which has no patched
  release, is gone from the tree with puppeteer-core v25. Node >= 22.12
  is now required, for `require(esm)`.
- Request-path work that was repeated per tile or per row is cached:
  the authenticated user, the related-source parent key set, and the
  layer schema. Item extents grow arithmetically on insert instead of
  collapsing the observation log.

### Added

- **Photos can be taken offline, and before the record exists.** The
  field app could not attach a photo without a connection, and could
  not attach one to a feature that was still being created. A captured
  file is now stored on the device against the feature and uploaded
  once the feature itself has landed; a record is not reported as
  synced while its photo is still on the phone. Photos follow their
  feature if it is deleted, discarded or removed with the deployment,
  and owed photos count as unsent work at sign-out.

### Changed

- The item page's "Access" tab is now "Share", which is what lives in
  it. Old `#access` links still land. A map's card offers its owner
  "Open map" rather than "Configure", since both led to the same place;
  a custom web app's editor button is "Open builder".
- Several places that named a format or a system noun now say what it
  means where that decides whether a feature is for you: the table
  name field shows an example instead of "snake_case", the import drop
  zone leads with "a spreadsheet with coordinates", the metadata
  importer says which software exports such a file, and four item
  types on the New item page carry a plain-language job line.

### Internal

- portal-web has a test runner. Eighteen specs cover the offline
  store's storage and sync layer against a spec-conformant IndexedDB:
  the edit fold, the atomic claim, the two-enqueue race, and the
  photo lifecycle. `src/lib` only; component tests are a separate
  decision.
- The field collect flow's strings go through the i18n catalogue
  (form chrome, photos and files, GPS strip, download refusals, the
  sign-out guard). Nothing a reader sees changes today; the other four
  locales fall back to English.

## [0.9.109] - 2026-09-04

### Fixed

- The offline app refreshes itself on a deploy, which 0.9.108 said it
  would and did not. The mechanism shipped but the value it needed
  never reached the browser, so it fell back to the old behaviour
  silently. Found by checking the running demo rather than the code.

## [0.9.108] - 2026-09-04

Field app release. An audit of the offline collection arc found two
ways for a collector's work to disappear and one way for the installed
app not to work offline at all; this fixes those and the mobile
behaviour around them. It also carries the first round of fixes from
a usability audit of the portal itself.

### Added

- **Import a CSV with coordinate columns.** (#160) The help article
  described this and nothing accepted a `.csv`. The New Data Layer
  wizard and the detail-page import now take one, detect the
  coordinate columns from a sample of the file (`LAT` / `LNG`,
  `x` / `y` and the like, not only `latitude` / `longitude`), and
  stream it through the same path as every other format with no size
  ceiling. The source columns stay in the attribute table.
- **The import drop zone accepts a drop.** It had said "Drop a spatial
  file" without ever handling one, so a drop navigated the browser to
  the file and discarded the half-filled wizard. A stray drop anywhere
  on the page while the panel is open is swallowed for the same reason.
- **GeoJSON joins the export menu.** The writer existed and was
  reachable from no UI. Both export menus also confirm what was
  written, with a row count and the format, and say so when a layer
  had no rows or the export failed, instead of closing silently.

### Fixed

- **Anyone who can read a map or web app can open it.** The card on an
  item's Overview showed its only button to owners and org admins, so a
  map shared with you had no way in. Readers get "Open map" into the
  existing read-only view; editors keep the builder.
- **The map search bar stops guessing.** A fully qualified place name
  that the geocoder did not know came back as "try a longer query". It
  now distinguishes a geocoder that is unavailable from a place that
  did not match, and says which.
- **List view shows titles at laptop widths.** Between roughly 640 and
  1000 pixels the title column collapsed to zero width and the type
  column rendered where the title should be, so a search for "bridges"
  listed three items as "Data layer", "Map", "Custom web app". Columns
  now appear as the room for them appears.
- **Dialogs open centred.** The open animation replaced the centring
  transform for its first 180 ms, which put every dialog down and to
  the right and could clip a confirm off a narrow window.
- **Editing a row shows the validation message, not the HTTP
  envelope.** Typing 18.5 into a whole-number field showed the JSON
  body; it shows the sentence inside it.
- **An offline edit no longer destroys the capture it edits.** Adding a
  feature with no signal and then correcting one of its attributes
  replaced the pending create with an update, which the server refused
  (it had never heard of the feature) and the app then parked as
  permanently failed. The only choices offered were to retry it
  forever or throw it away. Edits to an unsent capture now merge into
  it, and several edits to one feature cost one upload instead of
  several.
- **The installed field app works when opened with no signal.** It
  listed the deployments cached on the device and then dead-ended on
  the browser's no-internet page when you tapped one, because the
  deployment screen itself was never cached. It is now, with the
  deployment list as the fallback if a deployment has never been
  opened on that device.
- **Tapping a deployment no longer throws you out of the installed
  app.** The app declared a narrower scope than the pages it navigates
  to, so Android opened them in a browser tab and iOS dropped the
  full-screen mode. Anyone who installs the field app to their home
  screen hit this on the first tap.
- **The Android back button closes the open sheet instead of leaving
  the app.** Pressing it during a collect exited and discarded the
  form.
- **Forms are usable with the keyboard open on iOS.** The sheet sat
  behind the keyboard, so the field being typed into was often the one
  that could not be seen. Both sheets a collector uses most were also
  sized against a viewport that assumed the browser's URL bar was
  hidden, cutting off their bottom edge.
- **Cancelling a part-filled form asks first.** It used to discard
  immediately, so a mis-tap beside Submit lost everything gathered at
  that stop.
- **A refused submit takes you to the problem.** On a long form the
  validation message was often several screens below the fold, so
  Submit looked like it did nothing.
- **Tapping a feature no longer hides it.** The details sheet opened
  over the feature that had just been tapped; the map now moves out
  from under it.
- **A blocked location permission says so.** Previously the locate
  button just greyed out with no explanation of why or how to fix it.
- **"Remove from device" reclaims the offline map.** The largest part
  of a download, often the majority of its size, stayed on the device
  and in the storage total after removal.
- **Signing out clears the cached data.** Cached features, forms and
  pick lists from the previous session stayed readable on a shared
  tablet by whoever picked it up next. Unsent captures are deliberately
  kept, and sign-out now warns when there are any.

### Changed

- Failed uploads back off between attempts instead of retrying at full
  speed, and a lost connection no longer counts against that: walking
  back into coverage retries immediately.
- A download that could not fetch everything says what is missing
  rather than reporting itself as ready for offline use, and the space
  check before a download now accounts for map tiles, which usually
  dominate the size.
- Each deploy refreshes the offline app automatically, and an update
  can no longer reload the page while a form is open.

### Security

- **Creating an item requires `can_publish_items`.** `POST /api/items`
  had no authorization check beyond a valid login, so a viewer could
  create an item, become its owner, and hold edit, share and delete on
  it through the owner rule. The check now sits in the one place every
  caller passes through. portal-web stops offering viewers a wizard
  whose last click was a 403.
- The CSV coordinate sniff reads only files that resolve inside the
  ingest staging roots. The path it receives is server-built, so this
  is defence in depth against a static analysis finding rather than a
  live hole.

## [0.9.107] - 2026-09-03

### Changed

- Postgres: autovacuum gets an SSD-sized cost budget so it keeps up
  with bulk imports, and the slow-statement log threshold moves into
  the compose file with the rest of the server settings.

## [0.9.106] - 2026-09-03

### Changed

- **The production Postgres is tuned instead of running on stock
  defaults.** The compose file now sets memory, planner, parallelism,
  WAL, safety and logging settings sized for the demo host, with a
  comment on each and a note on which to scale with RAM. On the demo
  the database is 320 MB and was getting a 76% buffer hit rate from a
  128 MB cache and writing 22 GB of temp files a day from 4 MB sorts.
  `pg_stat_statements` is preloaded so the slowest queries can be read
  off the server rather than reproduced. Existing installs pick this
  up on the next deploy; the database restarts once, about fifteen
  seconds.

## [0.9.105] - 2026-09-03

### Fixed

- **Related counters answer in under a second on every map pan.** The
  0.9.104 fix bounded how many dashboard queries ran at once, but a
  counter that relates one layer to what is on the map (measurements
  at the sites in view) could still take 27 seconds on its own: the
  database picked a bad plan whenever the map extent narrowed the
  sites. The relate is now done in two short steps that cannot be
  misplanned.

## [0.9.104] - 2026-09-03

### Fixed

- **Dashboard numbers no longer time out under load.** On the water
  quality dashboard the "Measurements taken there" counter and several
  charts could sit on a dash or "Loading" after a couple of map pans:
  every counter re-read the whole 285,788-row layer, and enough of
  them at once pushed the last past the database's time limit. Answers
  are now kept until the layer changes, identical requests share one
  query, and the rest take turns instead of all hitting the database
  together. A first visit still computes; every visit after is
  instant.

## [0.9.103] - 2026-09-03

### Added

- **Add one layer of a data layer to a map.** On a data layer with
  several layers, each row of the Data tab now has its own "Add to
  map", so a map can take just the parcels from a service without the
  zoning and easements that live beside them. The layer arrives on the
  map under its own name. The header button still adds the whole item.

## [0.9.102] - 2026-09-03

### Changed

- The What's new card on the landing page describes editing from the
  map, which shipped across 0.9.97 to 0.9.101 without an entry.

### Fixed

- A test for the new tile invalidation was timing dependent on slow
  machines. No user-facing change; 0.9.101 was never deployed and
  this release carries it.

## [0.9.101] - 2026-09-03

### Fixed

- **Edits show up on the map immediately, on every server.** A saved
  shape, a new feature, or a deletion could stay invisible (or a
  deleted feature could stay visible) for up to a minute, because the
  map tiles were served from a per-server cache that nothing cleared
  on a write. The database now tells every server the moment a layer
  changes and the stale tiles are dropped.
- **New maps start on OpenStreetMap.** Carto now watermarks its
  hosted basemaps (Positron, Voyager, Dark matter) with "API KEY
  REQUIRED" unless you supply your own key, and Positron was the
  default for every new map. Those three stay in the library with a
  note about the key; nothing defaults to them any more. Existing
  maps keep whatever basemap they have: switch them in Map settings.

## [0.9.100] - 2026-09-03

### Added

- **Field edits the server refuses now wait for you instead of
  retrying forever.** When a queued edit comes back with a reason a
  retry cannot change (a value the layer's rules refuse, a layer you
  no longer have access to), the field app parks it and shows a red
  "edits need attention" chip beside the sync chip. Open it to read
  the server's reason and either retry the edit or discard it.
  Network trouble and server errors still retry on their own as
  before. The admin Field device queues page lists these rows first.
- Cross-origin access to the API is now per route. The public
  open-data endpoints (`/api/public/*`) stay open to any website,
  read-only, so other sites can load them into their own maps.
  Everything else answers only the origins in `CORS_ALLOWED_ORIGINS`,
  which defaults to none; the portal's own pages never needed it.

### Fixed

- **Edit shape and Delete in the map builder now actually select a
  feature.** In 0.9.99 the click was swallowed before it reached the
  tool, so neither could pick anything.
- The map builder's Edit toolbar now appears as soon as you add a
  layer you can edit, rather than after saving and reopening the map.
- The New feature form no longer asks for "Submitted at", "Submitted
  by" or "Schema version", which the server fills in itself. It used
  to refuse to submit until you typed a date it was about to
  overwrite.
- Pick lists a layer's fields reference are now looked up with the
  layer owner's access, not the editor's, so a value list the editor
  cannot see still validates.
- Filter and Calculate Field expressions now understand date and list
  columns: a date compares with a date or text and cannot be used in
  arithmetic, a list can only be tested for equality, and the preview
  orders dates the same way the database does.

## [0.9.99] - 2026-09-03

### Added

- **Edit a layer's shapes straight from a map.** The map builder gains
  an Edit toolbar next to the selection tools, on any layer you have
  permission to change: click a feature to drag its vertices (click a
  midpoint to add one), draw a new feature and fill in its attributes,
  or delete one. Together with the attribute editing added in 0.9.97,
  fixing a layer no longer requires building an editing app on top of
  it first. Snapping can be toggled while a tool is active.

### Fixed

- **Editing a record no longer clears the columns you did not touch.**
  An update replaced the whole record with whatever the client sent,
  so a client that sent only the fields it changed emptied every
  other one. Records collected in the field and then edited were
  losing their submission time this way. Updates now merge.
- **Who submitted a record is recorded from your sign-in, not from
  what the client sent.** The field app sends the value so it can
  show the record while offline, but the server no longer trusts it.
- Existing form submission layers are updated so "Schema version" is
  no longer required on them, matching the change to new forms in
  0.9.97. Without this, a field submission into an older form's
  layer would have been refused.
- A rejected save from the field app, the map builder, or Calculate
  Field now shows the reason in plain words rather than a status code
  or a raw error envelope.
- Calculate Field now respects the per-field editing restrictions an
  editor item sets, and no longer offers date or list columns, which
  it cannot compute.
- Bulk imports read the layer definition once per job rather than
  once per batch.
- A value outside a shared pick list's allowed entries is refused
  without listing the entries, which could otherwise reveal a list
  you were not given access to.

### Security

- Updated `golang.org/x/crypto` and `google.golang.org/grpc` inside the
  bundled PMTiles converter to their patched releases (CVE-2026-56854,
  CVE-2026-84304).

## [0.9.98] - 2026-09-02

### Security

- Updated four more indirectly-included packages (`fast-uri`, `qs`,
  `browserslist`, `postcss-selector-parser`) to their patched
  releases. No behaviour change.

## [0.9.97] - 2026-09-02

### Added

- **Edit a layer's attributes straight from a map.** Open the
  attribute table in a map you are building and double-click a cell to
  change it, on any layer you have permission to change. Previously
  the only way to correct a value was to build a dedicated editing app
  on top of the layer, which is a lot of ceremony for fixing one wrong
  entry. Cells on a layer with a defined list of allowed values offer
  that list rather than a free-text box.
- **A Calculate button on the attribute table.** Setting a column for
  many rows at once from a formula already worked, but the only way to
  reach it was to right-click a column heading, which nothing told
  you. The dialog now also lets you choose which column to write to,
  and takes the result type from the column itself instead of asking
  you to pick one that might not fit.
- `GET /api/items/permissions?ids=a,b,c` answers "what may I do with
  each of these" for up to 100 items in one call. Items you cannot see
  are omitted rather than returned as all-false.

### Changed

- The "Schema version" column on a form's submissions layer is no
  longer marked required. Only a submission made through the form
  itself can know it; a record collected in the field against the same
  layer legitimately has none. New forms get the corrected definition;
  existing ones are updated by a migration in 0.9.99.

### Fixed

- **Values that do not fit a column are now refused instead of
  stored.** Nothing had ever checked a saved value against the field
  definitions the layer advertises, so text could land in a number
  column, a value outside a defined list could land in a list column,
  and a field marked as required could be saved empty. Saves are now
  checked, with a message naming the field and what it would not
  accept. Values that convert cleanly still convert, so existing
  imports keep working.
- Two datasets on the public demo were storing values their own
  definitions did not allow, and have been corrected: sample dates in
  the water-quality measurements, and identifiers on the Elkins
  buildings.
- **Field submissions captured offline now record who submitted them
  and when they were captured**, matching what an online submission
  has always recorded. Rows collected in the field were arriving
  without either, and the responses view had been quietly falling back
  to the row's creation time.
- Map builders shared with you for editing no longer appear read-only.
  The builder was checking for ownership rather than for edit
  permission, which no sharing level could satisfy.
- Calculating a column no longer silently writes to a column the layer
  does not have, which produced a value nothing displayed and left the
  author thinking the run had done nothing.

### Security

- Updated two dependencies pulled in indirectly (`mysql2`,
  `@xmldom/xmldom`) to their patched releases.

## [0.9.96] - 2026-08-28

### Fixed

- **Traffic stats counted datacenter machinery as human visitors.**
  The rule that recognises a visit from a server farm sat below a
  test for browser evidence, and since a headless browser loads the
  page's JavaScript like anyone else, it was never reached. Fifty-one
  visits from Microsoft, Amazon, Google, Fastly, Cloudflare and
  Scaleway address space were being counted as people, including one
  that read 72 pages in 26 seconds. Origin is now weighed first, with
  a carve-out so that a visit which genuinely went several pages deep
  over several minutes still counts as a person, because real
  visitors do arrive through privacy relays and company networks.
- **A map left open in a tab no longer reads as a long visit.** The
  map's presence heartbeat fires every few seconds for as long as the
  page exists, so a visit could never fall quiet and the idle cut-off
  could never fire; the longest visit on record, 6h 35m, was 72%
  heartbeat. Keepalive traffic is now excluded from visit length
  entirely.
- Added a rule for several shallow visits arriving from one network
  minutes apart wearing different device identities, which is what a
  single operator rotating disguises looks like.

Together these take the 30-day figures from 223 visitors to 186, and
the median visit from 36 seconds to 66, because the visits that were
dragging it down were never people.

## [0.9.95] - 2026-08-27

### Fixed

- **Traffic stats no longer count the browser's link prefetching as
  page views.** Opening one page makes the app quietly pre-load
  every link on it, which the stats page was counting as a burst of
  visits ("19 pages in 16 seconds"). Prefetches are now classed as
  machinery, and a backfill pass re-tags the retained history so
  past sessions read honestly too.

## [0.9.94] - 2026-08-25

### Fixed

- **The designer canvas is now a true viewport.** The canvas used
  fixed-height rows while the live app squeezes the page into the
  reader's screen, so a widget that looked whole while authoring
  could arrive clipped in half. The canvas now uses the exact grid
  model the runtime uses (equal-fraction rows over the same row
  count), previews paint with the app's theme instead of the
  portal's, and drag, drop and resize all track the live row size.
  What you lay out is what ships.

## [0.9.93] - 2026-08-25

### Fixed

- **Designer widgets now occupy exactly the space they will occupy
  live.** The canvas added its own title strip to every card, so
  everything previewed taller than it runs and lining a layout up
  against the live app was guesswork. The strip is now a floating
  chip that appears on hover or selection and takes no space, and
  overlapping widgets stack in the designer exactly as they will at
  runtime (a filter laid over a map previews over the map).

## [0.9.92] - 2026-08-25

### Fixed

- **The app designer's canvas now previews widgets as they will
  actually run.** The filter widget, time slider, search, print,
  select, export, basemap gallery, embed, bookmarks, coordinates,
  my-location, elevation profile, magic outline and the three
  feature-editing widgets all rendered as grey placeholder boxes;
  they now render live, and a widget set to tool mode previews as
  the toolbar button it ships as. Laying a page out no longer means
  guessing what a box will turn into.

## [0.9.91] - 2026-08-25

### Fixed

- **A filter now narrows the whole page, not just the map.** A
  selection applies to every data source reading the same layer
  (three site KPIs over one sites layer all narrow together now),
  and to related sources through the relate. Charts and KPIs whose
  numbers arrived through a relate also re-fetch immediately; they
  previously updated their caption and quietly kept the old
  numbers until the next auto-refresh.

### Added

- **The map flies to the filtered features.** Picking a filter
  value or clicking a chart bar zooms the map to the extent of the
  matching features, computed server-side under the same sharing
  scope as everything else. On by default; each Map widget has an
  "On filter" setting to keep the current view instead.

## [0.9.90] - 2026-08-25

### Fixed

- **The attribute table's new relate actually narrows.** v0.9.89's
  endpoint validated the relate, authorized it, and then dropped it
  in a forwarding wrapper, answering with the whole layer. Caught
  by a negative control minutes after deploy; the forwarding
  contract test now covers the new keys.

## [0.9.89] - 2026-08-25

### Added

- **A dedicated Filter widget for dashboards.** A dropdown or chip
  row of one field's values (with live counts); picking one narrows
  every widget on the page, exactly as clicking a chart bar does.
  The option list comes from the same server aggregate the charts
  use, so it respects the viewer's sharing scope.
- **Starting a Custom Web App now offers a map.** Create an empty
  map named after the app, or pick an existing one; an existing
  map's data layers become the app's data sources immediately, so
  the first chart has something to read.

### Fixed

- **The attribute table now honors the full source scope.** A
  layer's authored filter, the "follow this map" viewport, the
  relate to a parent layer, the page's cross-filter selection and
  the time slider all reach the table's rows now; before, the one
  widget that lists rows was the one that ignored most of what
  narrowed them. Anonymous viewers get the table too: the endpoint
  behind it gained a public mirror.
- **Picking a map for an app promotes its layers to data sources
  automatically.** No more re-adding each layer by hand in the
  Layers panel before anything is chartable.

## [0.9.88] - 2026-08-24

### Added

- **A group's page now shows what is shared with it.** A new
  "Shared with this group" section lists every shared item the
  viewer can see, with the item's type, owner and the permission
  the group holds, a link to the item's detail page, and (for the
  item's owner or an org admin) a one-click remove that revokes
  the group's access without touching the item.

## [0.9.87] - 2026-08-24

### Changed

- **A dataset's Data and Structure are now separate tabs.** The Data
  tab holds importing, browsing and analyzing rows; the new
  Structure tab holds the layer and field builder, the event-layer
  wizard and the schema save. Both share one unsaved draft, so a
  layer added in the builder is immediately available in the Data
  tab's import picker, and switching tabs never discards an edit.
- **The Housekeeping page now uses tabs too.** Review (stale and
  expiring things, storage, maintenance actions), Cleanup (broken
  references, orphaned uploads), Starters (app templates and
  themes) and Schedule, instead of six cards in one long scroll.
  Selections and dialogs survive switching tabs.

## [0.9.86] - 2026-08-24

### Fixed

- **Deleting an offline area, or the whole deployment, now cleans up
  its prepared map files.** Previously the built archives stayed in
  storage forever, and rebuilding an area stacked a new archive next
  to the old ones. The database now enforces the link between
  packages and their item, superseded builds are pruned, and the
  nightly refresh sweep checks all deployments in one query instead
  of one query per area.

### Changed

- The item page tabs, the metadata panel and all of the offline map
  surfaces now go through the translation catalog instead of
  hardcoded English, so the four non-English locales can pick them
  up.
- The stats strip on a dataset's item page refreshes when a layer's
  fields change, not only when the item itself is saved.

### Docs

- `PORTAL_BASEMAP_PMTILES_URL`, the optional mirror for the vector
  basemap the offline builder clips from, is now documented in both
  env examples. The URL must not carry credentials; it appears in
  worker logs.

## [0.9.85] - 2026-08-24

### Fixed

- **The Layers panel in the field now actually shows the layers.**
  The list had been squeezed out of view by the sections above it
  (basemap, detail pickers, download, prepared maps) as those grew;
  on a phone the panel could show everything except the thing it is
  named after. The layer list now comes first and the whole panel
  scrolls as one.

## [0.9.84] - 2026-08-24

### Fixed

- **The downloaded offline map could go blank on maps that also carry
  an imagery or tile overlay.** Toggling a layer was enough to
  disconnect the map from the downloaded file. Found in the weekly
  code review before it was ever hit in the field.
- **Every prepared area now downloads, not just the first.** A
  deployment split into areas for different crews previously claimed
  all areas were included while only fetching one.
- **The offline panel no longer warns that the basemap will not work
  offline when a prepared map is about to make it work offline.**
- **Server error messages from a failed map build no longer include
  the address the server fetched from**, which for self-hosted
  installs can contain access credentials. Only the hostname is kept.

## [0.9.83] - 2026-08-24

### Fixed

- **The "Download for offline" button in the top menu could still
  fetch map tiles one at a time**, while the same button in the
  layers panel used the prepared map. Which one you got depended on
  what you had tapped earlier in the session. Both now use the
  prepared map.
- **Changing the detail level before downloading is no longer
  ignored.** The download used the range you had set previously, not
  the one on screen.

## [0.9.82] - 2026-08-24

### Fixed

- **The prepared map is now part of "Download for offline", not a
  separate control.** It was added only to the layers panel, so the
  download button most people use kept fetching map tiles one at a
  time. There is one download again, and when your team lead has
  prepared an area it uses that instead.
- **A download in progress can be cancelled.** The only button was a
  disabled "Working...", which left no way to stop a large download
  short of closing the tab. Anything already saved stays on the
  device.
- **The offline panel could show nothing at all**, on devices that
  support it, with no error to explain why.

## [0.9.81] - 2026-08-24

### Added

- **Offline maps for field deployments are now prepared once, on the
  server.** Taking a deployment offline used to mean each collector's
  device fetching map tiles one at a time. For a county-sized area
  that is over a million requests and tens of gigabytes, and it is
  aimed at map servers whose terms do not allow it. The portal now
  prepares a single map file per area, typically under ten megabytes
  for the same ground, and everyone on the crew downloads that.

  Set areas up on a field deployment under **Offline areas**. The
  extent comes from the deployed map, so the only choice is how much
  detail to keep, with the download size shown before you commit.
  Areas can rebuild themselves weekly, monthly, or not at all.

  In the field, the layers panel lists the prepared areas with their
  size and a Download button. Once downloaded the map draws with no
  signal at all, including street names, and nothing is fetched from
  the internet to render it.

## [0.9.80] - 2026-08-24

### Fixed

- **A small scrollbar appeared over the last item tab.** The tab row
  can scroll sideways when there is not enough width for every tab,
  and a one pixel detail of the underline was enough to make it think
  it could scroll downward too. The row no longer scrolls vertically.

## [0.9.79] - 2026-08-24

### Changed

- **Item pages are now organised into tabs.** Every item has Overview,
  Metadata and Access; a dataset also gets Data and Source. Sharing
  used to sit at the bottom of a single long column, which on a
  dataset meant scrolling past a map, a statistics strip, a source
  panel, a field list, a version history and a schema builder to reach
  it. Links that pointed at the sharing section still work and now
  open the Access tab.

### Added

- **A Metadata tab that shows what an item actually records.** The
  description and tags used to hide inside a collapsed strip, and the
  license, creation date, source file, source format and original
  projection were not shown anywhere. They now sit in a details column
  alongside the item's identifier and, for a dataset, the storage
  reference for each layer, both copyable in one click. Anything the
  item has not recorded says so rather than showing a guess.

## [0.9.78] - 2026-08-24

### Fixed

- **A basemap that failed to load could stay blank permanently.** If a
  basemap provider refused a request, for instance after rate
  limiting a large offline download, the refusal was stored as though
  it were a map tile and served from then on, leaving a blank map with
  nothing to indicate why. Failed responses are no longer stored, and
  this update clears any that were already saved on your device.

## [0.9.77] - 2026-08-23

### Fixed

- **The Add button in the field no longer appears when there is
  nothing to add.** In a deployment whose layers are all view-only,
  the round + button still appeared and did nothing when tapped. It
  now only appears when something can actually be collected, and when
  nothing can, the map says so and points at the setting that
  controls it.

## [0.9.76] - 2026-08-23

### Fixed

- **Offline downloads no longer pre-fetch basemaps that forbid it.**
  Downloading an area used to pull every basemap tile in view at
  every zoom, and most basemap providers, including OpenStreetMap and
  Carto, explicitly prohibit that and block deployments that do it.
  Your data, forms and any basemap you host yourself still download
  as before; when a basemap cannot come along, the download panel now
  says which provider and why instead of leaving you with a blank map
  in the field. Tiles you have actually looked at are still cached,
  which is both allowed and expected.

## [0.9.75] - 2026-08-23

### Added

- **Field deployments are now findable.** There is a "Field" entry in
  the sidebar, opening the list of everything set up for field
  collection, with what each one has cached offline and how many edits
  are waiting to sync. The page already existed; nothing linked to it,
  so you had to know the address.
- **Point your phone at the screen to open a deployment on it.** A
  deployment's page now shows a QR code alongside its link, because
  field collection is the one thing you set up at a desk and need in
  your hand outdoors. The link is also there to copy if you would
  rather send it.

## [0.9.74] - 2026-08-22

### Fixed

- **The back arrow now leaves the builder.** In the viewer, app
  designer, editor, form designer, map editor and print template, the
  arrow at the top left pointed at the page you were already on, so
  clicking it did nothing. It goes back to your items.

## [0.9.73] - 2026-08-22

### Fixed

- **Long item titles are no longer cut off.** The title shared a line
  with the labels beside it and lost its ending to an ellipsis, so the
  one thing that tells you which item you are looking at was the part
  that got shortened. It now has the line to itself and wraps.

## [0.9.72] - 2026-08-22

### Fixed

- **The new dataset preview no longer resets while an import is
  running.** The page reloads itself every few seconds to update the
  import progress, and each reload was rebuilding the map from
  scratch, throwing away wherever you had panned or zoomed to. It also
  now follows its container when the surrounding panels change width
  instead of waiting for the whole window to be resized.

## [0.9.71] - 2026-08-22

### Added

- **A dataset page now opens with a live map of the data instead of
  nothing.** Multi-layer datasets, which are what the importer has
  produced for months, had no map and no numbers anywhere on the page:
  the preview and the feature count only ever existed on the older
  single-layer path, so the newer datasets were the poorer ones. The
  preview is pannable and draws the same tiles the map editor draws,
  which means it shows exactly the rows you are allowed to see.
- **Six figures under the preview**: features, shape, coordinate
  system, fields, layers, and when it last changed. The feature count
  is counted at the moment you look, not read from a number stamped at
  import time, so it stays right after edits and is correct for
  viewers limited to part of the data. If the count cannot be reached
  it says so rather than showing a number that might be wrong.
- **The pills under a title now say what the dataset is made of**,
  adding shape and license next to the type and who can reach it, and
  spelling out access in words rather than showing the stored value.

## [0.9.70] - 2026-08-22

### Fixed

- **Visitor stats had recorded nothing since 19 August**, bot traffic
  included, and the three missing days are now recovered rather than
  lost. The collector bookmarked each access log by inode. Log
  rotation hands the same inode straight back out to the next file, so
  a new log arrived carrying the previous one's bookmark: usually a
  read position past its own end, which made it look permanently
  caught up. Logs are now identified by their contents, so a reused
  inode is recognised as a different file.
- **Traffic totals before that date were roughly a fifth too high.**
  The same bookmark confusion, in the other direction, re-read a log
  the collector had already stored and counted every line in it twice.
  35,849 duplicated requests have been removed, and a request already
  recorded can no longer be recorded a second time, so re-reading a
  log is now free.

## [0.9.69] - 2026-08-22

### Fixed

- **Counters and charts on related records now answer in under a
  second**, down from twelve. Together with v0.9.68 that takes the
  water quality dashboard's "Measurements taken there" from a request
  that timed out to one that lands before you notice. A filter that
  matches only a handful of records is a couple of hundred
  milliseconds slower, which is the trade: a predictable ceiling
  instead of a fast best case and no ceiling at all.

## [0.9.68] - 2026-08-22

### Fixed

- **Counters and charts built on related records answer in about a
  second.** They took forty, which is past the server's limit, so
  clicking a chart left them showing their previous number with
  nothing to say the request had failed. On the water quality
  dashboard that is "Measurements taken there", which sat unchanged
  while everything around it filtered.

## [0.9.67] - 2026-08-21

### Changed

- **The labels zoom range moved to the Labels tab**, where you would
  look for it. It was sitting under Style with the layer's own zoom
  range, because the two are stored together.

## [0.9.66] - 2026-08-21

### Changed

- **A layer's actions get their own tab.** Whether people can select
  a layer, highlight it on hover, search it, or edit it in the field
  were all sitting at the bottom of the Popup tab, below a list of
  popup fields long enough to hide them. They are their own tab now.
  Popup keeps its two on/off switches, moved above the field list so
  you can answer "does a popup appear" without scrolling past what it
  would say.

### Fixed

- **The settings column lines up with the layer list.** It started a
  header's height too low, so the two columns stepped down beside
  each other instead of sharing a top edge.

## [0.9.65] - 2026-08-21

### Changed

- **Layer settings open in a column beside the list.** Click a layer
  and its settings appear to the right, with the layer's name and
  what kind of layer it is at the top. They used to expand underneath
  the row, which pushed every layer below it down the page and put
  the list and the thing you were editing in different places.

## [0.9.64] - 2026-08-21

### Fixed

- **Reverted the aggregate change from v0.9.63**, which made counters
  on related records slower rather than faster. Anyone on v0.9.63
  should take this one. The speedup from v0.9.62 is unaffected.

## [0.9.63] - 2026-08-21

### Fixed

- **Counters and charts built on related records answer in about a
  second.** They took eight to fourteen, and clicking a chart pushed
  them past the server's limit, at which point the widget quietly
  kept its previous number. On the water quality dashboard that is
  "Measurements taken there", which used to sit unchanged while
  everything around it filtered. A filter that matches only a handful
  of records is now marginally slower, which is the trade: a
  predictable ceiling instead of a fast best case and no ceiling at
  all.

## [0.9.62] - 2026-08-21

### Fixed

- **Counters built on related records are fast now, and correct.**
  A widget that counts one layer through its relationship to another
  took twenty-three seconds on every map move, and clicking a chart
  pushed it past the server's limit, at which point it quietly kept
  showing its previous number. The same reading now takes under a
  second. On the water quality dashboard that is "Measurements taken
  there", which used to sit unchanged while everything around it
  filtered.

## [0.9.61] - 2026-08-21

### Changed

- **Layer settings are tabs.** Style, Labels, Filter and Popup,
  instead of six collapsible sections stacked in one column where
  reaching the last one meant scrolling past all of the first. Zoom
  range moved under Style, and the popup on/off switches moved back
  beside the popup content they belong to.
- **A legend can carry a title.** Give it one and it says what the
  colours are showing before the reader gets to a single swatch.
  Leave it blank and the panel is headed "Legend" as before.

### Fixed

- **The app designer shows your widgets instead of errors.** Counters
  read "No layer bound" in red and charts read "No target" on apps
  that were correctly set up and ran fine, because the canvas gave
  each widget only half of what it needs to find its data. Legends
  and layer lists drew grey boxes rather than their real contents.
  All of them now render on the canvas the way they will on the page,
  which is the whole point of laying a dashboard out visually.

## [0.9.60] - 2026-08-21

### Fixed

- **The map really does narrow on related records now.** v0.9.59 said
  it did. The filter was read, checked and then dropped one layer
  short of the database, so the map drew every feature and reported
  success. Anyone on v0.9.59 should take this one.

## [0.9.59] - 2026-08-21

### Fixed

- **The attribute table shows what the map is showing.** It listed
  every row regardless of the filter on the layer, so a filtered map
  sat next to a table that disagreed with it, and the table's own "Use
  selection as filter" button narrowed the map while leaving the table
  alone. Filtering now reaches the table on every kind of layer.
- **A table on a dashboard narrows when you click a chart.** It was
  reading the map's unfiltered layers, so it kept listing rows the map
  beside it had just hidden.
- **The map narrows on related records too.** Click a chart built from
  related records and the map layer drawn from those records now
  narrows with everything else. It used to keep every feature while
  the counters and charts moved, with nothing on screen to say the two
  disagreed.
- **Reading is easier on the landing page.** Every heading and
  paragraph below the top of the page was centred, which makes long
  copy hard to follow because the eye loses the left edge on each
  line. It reads left aligned now.

## [0.9.58] - 2026-08-20

### Fixed

- **A tile only says "filtered" when it is.** Clicking a chart marked
  every counter on the page as narrowed, including ones reading data
  the click never touched, so a correct number was captioned as
  something it was not. The caption now follows whether the filter
  actually reached that data.
- **The chart you click keeps its own context.** A chart that
  published a filter against another part of the page could end up
  re-filtering itself through the relationship between them, so every
  bar moved when you clicked one.

## [0.9.57] - 2026-08-20

### Added

- **A chart can filter the map even when it counts something else.**
  A chart built from related records answers a question about the
  things on the map: click "Iron" on a chart of measurements and the
  map can now narrow to the sites where iron was over the limit.
  Previously the click had nowhere to land, because the map's layer
  had no such column.

### Fixed

- **Small bars are clickable again.** A category worth 1 against an
  axis running to 1,000 was drawn thinner than a pixel, so the chart
  invited a click it could not receive.

## [0.9.56] - 2026-08-20

### Fixed

- **The legend now explains the map.** It listed one entry per layer,
  repeated once for every widget reading that layer, and drew
  everything as a dot, so rivers and county boundaries looked like
  points and a layer coloured into three classes appeared as a single
  unexplained row. Classified layers now list each class with its own
  label and colour, and each swatch is drawn as the shape the layer
  actually draws.

## [0.9.55] - 2026-08-20

### Fixed

- **A form can no longer be made impossible to submit.** Six question
  types were offered in the designer that nobody could actually
  answer, and marking one required blocked the whole form with no way
  out. They are greyed in the palette now, say so at the top of the
  form, and never block a submission.
- **Controls that did nothing are gone.** The viewer's Query tool
  shipped switched on with no query control anywhere; the editor's
  snapping panel had a self-snap checkbox and a tolerance slider that
  changed nothing at any setting. Report template is no longer
  offered when creating an item, because there is no editor for one.
- **Importing related records into a table works.** A layer with no
  geometry is a supported shape, and importing into one used to
  insert nothing and report success.
- **Emptying orphaned uploads reclaims what it should.** A finished
  analysis job kept its input files alive forever, so every merge an
  org ran permanently doubled its storage. One finished job on the
  demo was holding 16 GB.

### Changed

- **Charts colour their bars per category**, and can be given an
  explicit colour per category so a chart carries the same meaning as
  the map beside it.
- **Text widgets stop honouring the line breaks in your source.** A
  paragraph typed wrapped at 72 characters rendered as a narrow
  column no matter how wide the widget was.

## [0.9.54] - 2026-08-20

### Fixed

- **An app no longer draws its own unstyled copy over your map.**
  When a dashboard's data source pointed at a layer the bound map
  already showed, the app added a second copy on top with default
  styling, so carefully classed symbology rendered as one flat
  colour. The copy also downloaded the whole layer instead of
  streaming tiles, which is what made a large dashboard slow to
  settle.

## [0.9.53] - 2026-08-20

### Added

- **Charts can show a distribution.** Point one at a measurement
  column and it used to draw one bar per distinct reading. Now it can
  group the numbers into ranges: a set number of bars, a fixed range
  size, or ranges you name yourself so the chart cuts where your map's
  classes do. Clicking a bar filters the page to that range.
- **Reference lines on charts.** Draw a limit, a target, or a
  threshold across a chart, with a caption. A measurement chart is
  only readable against the standard it is being compared to.

### Fixed

- **Public apps no longer get whole-layer numbers from a related
  chart.** A chart scoped through a related layer sent that scope
  correctly and the anonymous endpoint quietly ignored it, so the
  numbers described everything instead of the selection. Nothing on
  screen said so.
- **The landing page centres what you feature.** Two or three items
  sat hard left in a four-wide grid with a third of the page empty
  beside them. The layout now follows how many items there are and
  how much room the screen has, and cards stay the same size either
  way.

## [0.9.52] - 2026-08-20

### Fixed

- **Housekeeping now checks the pointers that live in your portal
  settings**, not just the ones inside items. It reported a clean
  bill of health while the Branding page was openly showing two
  "Unknown item" rows in the featured list.
- **A share that lost its boundary is now reported.** When the
  boundary an area-limited share pointed at is deleted, the share
  falls back to no limit, so it quietly grants more than it was set
  up to grant. That was invisible until now.
- **Deleting an item for good cleans up after itself properly.**
  Permanently deleting an item removed it from folders but left it
  pinned to the landing page forever, and emptying the recycle bin
  on schedule cleaned up neither.

## [0.9.51] - 2026-08-20

### Fixed

- **"Auto fill" now works when symbolizing by category.** On portal
  data layers it produced no categories and said nothing, which
  looked like a broken button. It reads the field's distinct values
  from the server, most common first, and tells you when a field is
  empty or has more values than a map can carry.

## [0.9.50] - 2026-08-20

### Added

- **Counters and charts can count distinct values**, not just
  records. "1,480 acidic samples" might be one creek measured
  monthly for a decade; "392 acidic sites" is a map.

### Changed

- **The landing page leads with the live apps.** They were below the
  marketing copy and the whole changelog, so almost nobody reached
  them.

## [0.9.49] - 2026-08-20

### Fixed

- **Housekeeping no longer reports the built-in catalog as stale.**
  Basemaps, themes, and templates that ship with every org are meant
  to sit unused until someone picks one, so they satisfied every
  staleness signal forever and buried anything real.

## [0.9.48] - 2026-08-20

### Fixed

- **Custom apps failed to load in v0.9.47**, showing "Something went
  wrong" instead of the app. v0.9.47 is the only release that carried
  it and it was rolled back within the hour. The prod smoke checks
  now load the published dashboards, so a crash like this fails a
  build rather than a visit.

## [0.9.47] - 2026-08-20

### Added

- **An app's layers are now data sources that carry their own scope.**
  A layer says what it shows: every record, or only what is on a
  given map. Widgets pick a layer and inherit that, so a dashboard's
  pieces agree without setting it on every tile. Managed in a Layers
  panel in the builder.
- **A layer can be scoped through a related one.** A table with no
  location of its own follows a map through its parent: inspections
  are in view when their well is. Whatever narrows the parent narrows
  the child, including a chart click on it.

### Changed

- Widgets bind to a layer by a stable id instead of by position. This
  fixes wrong numbers, not just untidiness: removing a layer, or
  having one fail to load, used to shift every later binding so
  widgets silently answered about a different layer. Existing apps
  convert on open.

### Fixed

- **Auto-refresh can be turned back off**, and the layer picker shows
  layer names rather than a fragment of an internal id.

## [0.9.46] - 2026-08-20

### Added

- **One setting scopes a whole page to a map.** Charts and counters
  inherit it, so a dashboard's pieces agree without setting
  "follow a map's view" on every tile. A widget can still overrule
  it either way. Dashboard starters ship with it on; existing apps
  are unchanged.

### Fixed

- **Clicking a chart now filters the map too.** It narrowed the
  counters and the other charts and left the map showing everything.
- **Auto-refresh can be turned back off.** Setting it to 0 silently
  kept the previous value.
- **The designer no longer calls a working dashboard broken.** A map
  widget said "no map bound" when it was drawing the app's own layers,
  which is how every dashboard is built.
- **The layer picker shows layer names** instead of a fragment of the
  item's internal id.

## [0.9.45] - 2026-08-20

### Fixed

- **A horizontal bar chart labels every bar.** Four of thirteen
  decades came back blank, which defeats the point of the sideways
  layout.

## [0.9.44] - 2026-08-20

### Fixed

- **The clear-filter chip no longer shrinks the chart it belongs to.**
  It moves up beside the caption.

## [0.9.43] - 2026-08-20

### Fixed

- **Chart click filtering had no effect on the numbers.** The filter
  was validated and then dropped before it reached the database, so
  every panel kept showing its unfiltered total. v0.9.42 is the only
  release that carried it.

## [0.9.42] - 2026-08-20

### Added

- **Click a chart to filter the whole page.** Clicking a bar or a
  slice narrows every other panel that reads the same layer: the
  counters recount, the other charts regroup, and the map hides the
  features that are not in it. Click again, or the chip under the
  chart, to put the page back. Each narrowed panel says what it is
  filtered to, because a number that quietly answers a different
  question than its caption claims is worse than no number.

### Fixed

- **Charts and counters now follow the time slider.** Scrubbing back
  moved the map and the table while the numbers beside them stayed on
  today, with nothing on screen to say so.
- **Chart labels no longer collide.** The value axis printed its
  caption over its own numbers, long values ran into each other, a
  horizontal bar's number was clipped on the longest bar, and pie
  percentages were cut off at the top and bottom. Large values also
  print short now (3.8M rather than 3,759,450); the tooltip still
  gives the exact figure.

## [0.9.41] - 2026-08-20

### Added

- **Horizontal bar charts.** A category axis with long names ran out
  of room on a vertical chart and rotated or dropped its labels. The
  same chart on its side reads them left to right at full size.
- **Panels can be expanded to fill the page**, with a second press or
  Escape to put them back. Off by default and set per widget in the
  builder, because a single number gains nothing from a full page
  while a wide table gains a great deal. Expanding is a viewing
  state: a reload returns the layout the app's author published.

### Fixed

- **Charts no longer inherit a scrollbar** from the panel around
  them. A chart always fits its panel, so there was nothing to
  scroll to.

## [0.9.40] - 2026-08-20

### Fixed

- **An app now opens on its own data.** An app built on data layers
  without a saved map behind it inherited the national default
  viewport, so a county dashboard opened at continental zoom and the
  reader's first act was to zoom in. The map now starts framed on the
  layers the app uses. An app that points at a saved map still opens
  where that map says, because that viewport was a deliberate choice.
- **Charts squeezed beside a tall map no longer offer a scrollbar.**
  They shrink to the room they have.

## [0.9.39] - 2026-08-19

### Fixed

- **Indicator tiles no longer grow a scrollbar** when their caption
  wraps to two lines.
- **Large totals print whole.** A summed area showed as
  "798,587.58"; anything past a thousand now drops the decimals
  unless you ask for them.

## [0.9.38] - 2026-08-19

### Added

- **The app builder now shows your data widgets while you lay them
  out.** Indicators, charts, and attribute tables drew a grey
  placeholder box on the design canvas, so building a dashboard meant
  arranging boxes and then opening the app to see what you had made.
  They now render with real data on the canvas, using the same
  components the published app uses, so what you arrange is what you
  get. Map-driven widgets keep their existing previews for now.

## [0.9.37] - 2026-08-19

### Added

- **Charts say what they are showing.** Pie charts now always carry a
  legend, on the right so it fits a dashboard tile, and slices with
  room show their share as a percentage. When a field has a long tail
  of one-off values the smaller ones collect into a single "Other"
  slice that says how many categories it covers, so the chart stays
  readable without hiding anything. Bars now show their value above
  them, and features with no value for the grouping field read "(no
  value)".

## [0.9.36] - 2026-08-19

### Fixed

- **Charts drew their axes and labels but plotted nothing.** On a
  page with a live map the bars restarted their entrance animation
  every time anything else on the page updated, so they never
  finished appearing; they would occasionally fill in once the page
  went quiet, which made it look like slow loading. Charts now draw
  their data immediately.

## [0.9.35] - 2026-08-19

### Fixed

- **Charts squeezed into a dashboard tile could not work out how much
  room they had**, and rendered empty until something else on the
  page resized.

## [0.9.34] - 2026-08-19

### Fixed

- **Charts squeezed into a short tile drew over their own labels.**
  The bars ran past the axis line and through the category names. A
  chart with too little room now scrolls rather than rendering
  something misleading, and the dashboard layouts give their charts
  more height to begin with.

## [0.9.33] - 2026-08-19

Presentation fixes for the dashboard widgets, found by building one
on real data.

### Fixed

- **Indicators no longer print their caption twice.** The tile showed
  its label in the header and again under the number.
- **A pie chart with dozens of slices is readable again.** Grouping by
  a field with a unique value per feature produced a legend that
  swallowed the chart; past a dozen slices the labels move to the
  tooltip.

## [0.9.32] - 2026-08-19

Dashboards, built as widgets inside the web app builder rather than
as an app of their own. No schema changes.

### Added

- **Dashboards.** Two new starting layouts in the web app gallery,
  KPI Dashboard and Operations Board, plus an Indicator widget that
  shows a single number (a count, total, or average) from any layer,
  with its own caption, units, and an optional target to compare
  against. Because these are ordinary widgets, an indicator can sit
  on a map app and a dashboard can grow a map, an editing tool, or a
  second page: a dashboard here is a web app that starts from a
  dashboard layout, not a separate kind of thing you can get stuck
  inside.
- **Charts can finally be configured.** The chart widget shipped
  without a settings panel, so it could not be grouped by a field.
  It now has one: pick the layer, the chart type, the field to group
  by, and what to measure, with the field list read from the layer
  itself.
- **Auto-refresh.** An app can refresh its data on a schedule; the
  dashboard templates come set to once a minute. Refreshing pauses
  while the page is in a background tab, and any single widget can
  be pinned to manual.

### Changed

- **Charts are much faster on large layers, and now respect who is
  looking.** A chart used to download every feature in a layer and
  count them in the browser. The portal now computes the totals and
  sends just the answer, which also means the numbers honour the
  same sharing rules as the features: someone limited to an area, or
  to their own records, sees totals for what they can actually see.
- **The unbuilt "Dashboard" item type is no longer offered.** It
  only ever produced a placeholder page. Anything created that way
  now explains where dashboards live and links to the web app
  builder; nothing else changes.

## [0.9.31] - 2026-08-19

Adds a STAC API and repairs the backup panel's handling of runs whose
process died. Contains one migration (a liveness timestamp on backup
runs); it applies automatically on deploy. On a deployment that
restores its database from a snapshot on a schedule, re-capture the
snapshot after upgrading so the new column survives the next restore.

### Added

- **A STAC catalog of your raster layers.** QGIS 3.42 and newer ships
  a native STAC browser, so the portal's imagery, elevation, and
  other raster layers can now be browsed from stock QGIS with no
  plugin: footprints on the canvas, filtering by area and date, and
  the layer's files and tiles one click away. Public rasters are
  served anonymously; signing in (an API key works) shows every
  raster you can see, with sharing rules applied as everywhere else.
  Searches with filters the server does not support are refused with
  the offender named, never answered with unfiltered results.

### Fixed

- **A backup interrupted by a restart no longer haunts the panel.** A
  backup whose server process died (a deploy or crash mid-run) stayed
  "In progress" forever: it could not be deleted, cancelling it did
  nothing, and no new scheduled backup would start for six hours.
  Running backups now carry a liveness signal, so one that dies is
  closed out as failed within minutes, on its own.
- **The backup panel now offers Stop for a running backup.** The
  server has supported stopping one for a while, but the panel only
  offered Delete, which is refused for live runs; the refusal then
  surfaced as a raw error code instead of the server's explanation.
  Errors now show the actual reason in plain language.
- **Backups whose file no longer exists say so.** A history entry can
  outlive its archive (moved, deleted by hand, or restored from an
  old database snapshot); the panel offered Download and Restore
  anyway, which could not work. Those entries are now labeled and the
  buttons withheld.

## [0.9.30] - 2026-08-18

### Fixed

- **Raster and point cloud items now have a map extent.** Their
  extents were computed at upload and then never copied into the field
  that search and clients read, so geographic search never matched a
  raster, and "Zoom to Layer" on one in QGIS went to the whole world.
  New uploads record it, and existing items are filled in during the
  upgrade.
- **Asking the OGC API for a filter it does not support is now an
  error instead of a wrong answer.** A request with an unsupported
  parameter (for example a date filter) used to return data as if the
  filter had been applied, with no way to tell it had been ignored.
- **The OGC conformance declaration now matches what is actually
  served.** It claimed a catalogue class that does not exist in the
  standard and two tile classes with no matching endpoint; the missing
  per-collection tilesets list now exists, and the invented and
  unsupported claims are gone. Responses also carry the media types
  the documents advertise for themselves (GeoJSON for features,
  Mapbox style JSON for styles, OpenAPI for the API description).

## [0.9.29] - 2026-08-17

### Added

- **Data layers now report how many features each layer holds.** The
  per-layer feature count is stamped after every import and kept
  fresh by the housekeeping extent recompute, which also backfills
  existing layers on its next run. Client software uses it to pick a
  sensible default: the QGIS plugin (0.16.0) opens layers at or
  under 50,000 features as real feature layers with working
  attribute tables, and keeps larger ones on fast tiles.

## [0.9.28] - 2026-08-17

### Added

- **Signed-in access to layers as real features.** A new signed-in
  data feed at /api/ogc serves every data layer you can see, not just
  public ones, in the standard format desktop GIS software reads
  (OGC API Features). In practice: private and organization layers
  can now be opened in QGIS as true feature layers with working
  attribute tables, using the same read-only key that already draws
  them. Everything you are limited to stays limited: geographic
  limits on shares and own-rows-only scoping apply to every read,
  including single-feature lookups.

## [0.9.27] - 2026-08-15

### Added

- **Every raster layer can now be drawn by desktop GIS software.**
  0.9.26 did this for layers stored as a tile package. Layers stored
  as a single image file were still left out: the file is served
  whole, and the only way QGIS could read one was to open it over the
  network itself, which hangs QGIS outright whenever a saved project
  containing such a layer is reopened. The portal now serves map tiles
  for these layers too, off the same address as the others, so a
  desktop map draws them like any other tile service and nothing has
  to open the file.

  Elevation layers are included, and are drawn as a grey picture of
  the terrain. Download the file itself if you need the elevation
  values for analysis.

  Which kind of file backs a layer is worked out per request, so a
  desktop map saved while a layer was still being converted keeps
  working after the conversion finishes.

## [0.9.26] - 2026-08-14

### Added

- **Tile layers can now be drawn by desktop GIS software.** Layers
  stored as a tile package could only be viewed in the portal itself:
  the file is served whole, and QGIS has no way to read that particular
  package format, so those layers could not be added to a desktop map
  at all. The portal now serves their individual map tiles directly, so
  QGIS and similar tools can draw them like any other tile service.
  Private and organization layers still require sign-in, and public
  ones stay public.

### Fixed

- **A tile package uploaded directly could not be served.** Only
  packages the portal built itself were reachable; one supplied ready
  made resolved to nothing and returned "not found". These now serve
  correctly, without loosening who is allowed to see them.

## [0.9.25] - 2026-08-13

### Fixed

- **A notification stranded mid-send is now rescued even while email
  delivery is down.** The recovery from 0.9.23 only ran while the mail
  server was reachable, but a send is most likely to be interrupted
  exactly when mail is flaky; a stuck message is now requeued regardless
  and simply waits for delivery to come back.

## [0.9.24] - 2026-08-13

Fixes a build break in the 0.9.23 test suite that turned CI and the
image scan red (a strict-mode type error in a new unit test; no runtime
change). 0.9.23 was never deployed; deploy 0.9.24 instead.

## [0.9.23] - 2026-08-13

Worker crash recovery. Adds one migration (two nullable timestamp
columns); applied automatically on deploy.

### Fixed

- **A crashed import or interrupted notification no longer strands
  forever.** If the server was interrupted partway through an ArcGIS
  Online migration, the import wizard would spin indefinitely; the job
  now times out and reports that it stopped, so it can be started again.
  Likewise a notification whose send was interrupted mid-flight used to
  get stuck invisibly; it is now automatically requeued (or, once its
  retries are spent, marked failed) and can be retried from the admin
  screen.

## [0.9.22] - 2026-08-13

Upload-size hardening. No schema changes.

### Fixed

- **Upload size limits are now enforced by the server, not just
  advised.** A presigned upload returned a size cap that the browser was
  trusted to honour, so a determined authenticated user could upload an
  arbitrarily large file, including into the small public prefixes
  (avatars, hero images, thumbnails) that are never garbage-collected,
  exhausting storage. The server now refuses an over-cap upload and signs
  the size into the upload URL, so the storage backend rejects anything
  larger.

## [0.9.21] - 2026-08-13

Memory-safety fix for large uploads. No schema changes.

### Fixed

- **A large file upload no longer loads the whole file into server
  memory.** The import upload endpoints (the layer probe, the
  create-wizard's staged upload, and the direct per-layer import)
  buffered the entire upload in the API's memory for the life of the
  request, so two concurrent county-scale imports could exhaust a
  replica. Uploads now write straight to disk, bounding memory
  regardless of file size. (The in-browser preview and the legacy v2
  import still buffer; a follow-up covers those.)

## [0.9.20] - 2026-08-13

Memory-safety fix for reads of large layers. No schema changes.

### Fixed

- **Reading a whole layer as GeoJSON no longer risks running a server
  replica out of memory.** The endpoints that return a full layer (the
  map's overlay source and its anonymous public equivalent) loaded the
  entire collection into memory and serialised it in one pass, so a few
  concurrent reads of a large public layer could exhaust a replica, and
  the response was silently capped at 100,000 features. They now stream
  the response: memory stays bounded regardless of layer size and the
  cap is gone. Paged reads and single-feature lookups are unchanged.

## [0.9.19] - 2026-08-13

Fixes a hang introduced with the atomic import in 0.9.18. No schema
changes; recommended if you are on 0.9.18.

### Fixed

- **A replace-mode import of an unreadable file could hang instead of
  failing cleanly.** The atomic replace added in 0.9.18 rolls back
  correctly on a bad file, but the rollback itself could hang while the
  bulk-load connection was mid-transfer, leaving the import request open
  and the layer's rows held in an uncommitted state until the connection
  was cleared. The rollback now tears the connection down directly,
  which cannot hang. Caught by running a corrupt-file import against the
  live demo.

## [0.9.18] - 2026-08-13

Two follow-up fixes from working through the lower-priority tail of the
2026-08-13 review. No schema changes; safe upgrade.

### Fixed

- **A failed replace-mode import no longer empties the layer.** The
  per-layer import endpoint (the one the Python client uses) wiped the
  target layer in a separate step before loading the new data, so a
  corrupt file, an empty source, a wrong layer name, or any error part
  way through left the layer empty. The wipe and the load now happen in
  one transaction: on any failure it all rolls back and the existing
  data is left exactly as it was. The import is also faster.
- **A background analysis job can no longer hang forever if it crashed
  at one specific moment.** A contour or similar job that was
  interrupted between preparing its result and queuing the load could
  sit "in progress" indefinitely; it is now recovered and reported as
  failed so it can be retried.

## [0.9.17] - 2026-08-13

A remediation release from a second deep security and reliability review.
Contains one database migration (the print render token store). Safe
upgrade. Several of the fixes matter specifically to deployments that run
the API at more than one replica, which the production compose file does.

### Security

- **The external-service proxy could be steered at internal addresses
  through a redirect.** When the portal fetches a connected service on
  your behalf, it checked that the service URL was not internal, but then
  followed HTTP redirects without re-checking. A service whose URL
  redirected to an internal address (including a cloud provider's
  metadata endpoint) could have its response relayed back. Every hop is
  now re-validated, and the same fix applies to the service probe and the
  geocoder and OpenStreetMap endpoints. Server-side fetches also gained a
  timeout and a response-size ceiling.
- **Registering a relationship now requires edit rights on both layers,**
  not just the one you own. Previously a user who could only view the
  second layer could still alter its table through the relationship.

### Fixed

- **Printing and PDF export failed intermittently on multi-replica
  setups.** The one-time token that authorizes a render lived in the
  memory of a single API replica, so about half of renders, handled by
  the other replica, produced a blank or error page. Tokens now live in
  the database.
- **A database restore now pauses the whole portal, not just one
  replica.** The maintenance flag raised during a restore was
  per-replica, so a second replica kept serving traffic against a
  database being rewritten. The flag is now shared.
- **Scheduled jobs (backups, cleanups, notifications) recover after a
  database blip.** Leadership among replicas was decided once at startup
  and never rechecked, so a dropped database connection could leave those
  jobs running twice or not at all. Leadership is now re-verified
  continuously.
- **Auto-disabling inactive users now works for every account.** The
  housekeeping job looked users up in the identity provider by the wrong
  identifier and silently skipped accounts that predated it, so they
  stayed able to sign in.
- **Imports no longer fail on a whole file because of one uncommon
  geometry.** A geometry collection (produced by some KML and GML files)
  aborted the entire import; these are now imported, and coordinates that
  are not real numbers are reported clearly instead of failing cryptically.
- **Large object downloads and imports are more resilient.** Object reads
  now time out rather than hang if storage stalls, streamed downloads are
  released promptly when a viewer navigates away, and CSV export respects
  a slow client instead of buffering the whole file.
- **Deep paging of the OGC Features API is bounded** so a very large
  offset can no longer ask the server to load millions of rows at once.
- **Field data queued offline no longer gets stuck** in a mid-sync state
  on browsers without background sync; the in-app sync now recovers those
  records.
- **Backup cancellation responds mid-object** instead of only between
  files.

### Security tooling

- The bundled PMTiles converter is rebuilt with a patched
  `golang.org/x/net`, clearing a high-severity advisory the image scan
  flagged.

### Notes for operators

- This release adds one table (`print_render_token`) and applies its
  migration automatically on deploy. On a deployment that restores its
  database from a snapshot on a schedule, re-capture the snapshot after
  upgrading so the new table survives the next restore.
- Worker processes now cap their database connection pool
  (`DB_POOL_MAX`) so the combined demand from the API replicas, the
  workers, and the identity provider stays within PostgreSQL's connection
  limit. Nothing to configure; the defaults are set in the compose file.

## [0.9.16] - 2026-08-10

A one-line follow-up to 0.9.15.

### Fixed

- **The backup retention setting had no effect.** The portal read a
  `BACKUP_RETENTION_COUNT` setting and fell back to keeping 7, but the
  value was never passed into the container, so it always kept 7 no
  matter what was configured. Setting it now works.

### Notes for operators

- Retention is set through the environment, not the admin area. On a
  deployment that restores its database from a snapshot on a schedule,
  a value set in the admin area is reverted on the next restore; the
  environment setting is not.
- Worth setting deliberately after upgrading to 0.9.15: an archive is
  now roughly the size of your object store, so retention multiplied by
  that is what your backup volume needs to hold.

## [0.9.15] - 2026-08-10

A rework of the backup subsystem after it was found to have been
producing nothing for sixteen days, plus a rate-limiting fix. Contains
one schema migration. Safe upgrade.

**If you run a portal with a large object store, read the operator note
at the end of this section: your archives are about to get much bigger
than they used to be, and the default retention count may no longer
fit.**

### Fixed

- **Backups no longer need twice their own size in free disk.** A
  backup copied the entire object store to disk, then compressed the
  copy, in the same directory as the archives it keeps. Peak usage was
  bucket + database dump + archive. Because a `pg_dump` is already
  compressed and a GIS object store is mostly already-compressed
  imagery, compression buys almost nothing, so that came to roughly
  twice the size of everything being backed up. On a portal whose
  object store had grown, no retention setting was low enough to make
  a backup fit, and every attempt failed after filling the disk.
  Object data is now streamed directly into the archive. The archive
  format is unchanged and existing archives restore exactly as before.
- **A failed backup no longer prevents all future backups.** Old
  archives were only cleaned up at the end of a *successful scheduled*
  run, so once a backup failed for want of disk, nothing could ever
  free any, and running one by hand could not break the deadlock
  either. Cleanup now runs before every backup.
- **A backup that cannot fit now refuses to start**, and says how much
  space it needs and how much there is, instead of filling the disk
  and failing partway. On a portal where the object store shares a
  volume with something else, that failure could take the other
  service down with it.
- **A backup is now published only once it is complete.** Previously
  the archive was written under its final name as it went, so a backup
  killed partway left a file that looked like the newest good backup
  and was kept in preference to real ones.
- **A backup killed mid-run no longer stays "In progress" forever**,
  and its temporary files are cleaned up on the next start.
- **Rate limiting now applies per client.** The portal was reading the
  wrong address for every request, so all traffic on the internet
  shared a single allowance per endpoint: one heavy user could exhaust
  everyone else's, while no individual user was ever limited.

### Added

- **A backup health check.** The admin area can now report the age of
  the newest archive that actually exists on disk and whether that is
  overdue for the configured schedule. Nothing previously reported
  this, which is why sixteen days without a backup looked identical to
  sixteen hours.
- **Backups can be cancelled.** Previously a running backup could not
  be stopped at all; deleting its entry removed the record while the
  work carried on, leaving an untracked file behind. Deleting a
  running backup is now refused, with cancellation offered instead.
- **Two backups can no longer run at once**, which previously doubled
  the disk a portal needed at the worst possible moment.

### Notes for operators

- **Your archives will be much larger than before.** An archive is
  effectively a second copy of your object store, and compression does
  little on imagery. If your object store has grown since you set your
  retention count, multiply the two together before the next scheduled
  run: the default of 7 may no longer fit. Lowering retention or
  giving backups their own volume are both reasonable answers.
- **Give backups a volume that is not shared with your object store**
  if you can. A backup that fills a shared volume takes the object
  store down with it.
- Contains one migration; it applies automatically on upgrade.
- If a backup has been failing silently, the new health check will say
  so as soon as you upgrade. That is the point.

## [0.9.14] - 2026-08-09

Security fixes from a second deep review pass
(docs/handoff/deep-review-2026-08-09-pass2.md), covering object storage,
the anonymous public read surface, and share row-scope. Safe upgrade, no
database changes, nothing to configure.

Three of these make reads return **less** data than before. That is the
point: each enforces an access control that was configured but not
applied, so anything you lose was data the portal was already meant to
be withholding.

### Security

- **An item can no longer point at an arbitrary storage object.** The
  `storageKey` on file, tile layer and point cloud items is now pinned
  to its own type's object prefix on write, on read, and on delete. The
  items API previously accepted any key, and the public point cloud
  proxy reads with the portal's own storage credentials, which bypasses
  the bucket policy rather than riding it. Any account that could create
  an item, down to the lowest role, could therefore read or delete any
  object in the bucket, including the feedback screenshots meant only
  for admin triage. The same proxy no longer echoes a stored content
  type, so an upload that sniffs as HTML cannot execute as script on the
  portal's own origin.
- **Public data layers are clipped by their tier boundary.** A
  data_layer marked public with a geographic boundary attached was
  clipped for signed-in readers but served whole by `/api/public/...`
  and the OGC feeds. That also let a reader who was being clipped bypass
  their own clip by calling the public mirror instead. Six read paths
  now apply it, including single-feature OGC reads, where a caller who
  knew a feature id could otherwise walk outside the boundary one row at
  a time.
- **Share row-scope applies to reads, not only writes.** A share set to
  "own rows only" was enforced on `/features` and ignored by the paged
  read, attribute search, selection extent, and the vector tile. The
  tile is what the map renders from and it projects every declared
  field, so the restriction was effectively cosmetic. Ownership keys on
  the feature's creation, so a row stays yours after another editor
  touches it.

### Fixed

- **A CI safety guard was inert.** `REQUIRE_PYTHON_SPECS` and
  `SCRIPT_PYTHON` were never declared in `turbo.json`, so turbo stripped
  them before the tests saw them and the suite that checks a spawned
  script cannot read the worker's secrets could skip while the job
  stayed green. Same failure mode the database-backed suites hit once
  before.

### Notes for operators

- No schema migrations. No golden refresh needed.
- If one of your public layers has a geographic boundary attached,
  anonymous visitors and OGC clients will now see only the clipped
  extent. That is what the setting always promised; until now it was
  only honoured for signed-in readers.
- If any item somehow holds a storage key outside its type's prefix, it
  now 404s on read instead of serving the object, and purge logs and
  skips rather than deleting through it. A warning naming the item is
  written to the API log in that case.

## [0.9.13] - 2026-08-09

A security-hardening pass over the script execution feature, plus two
header-trust fixes and a CSV export correctness fix. All findings from a
full audit (docs/handoff/security-audit-2026-08-09.md). Safe upgrade, no
database changes. Everything script-related stays off unless enabled.

### Security

- **Script egress fence no longer reopens on restart.** It targets the
  executor's IP but was only re-applied every few minutes and the IP was
  dynamic, so each deploy or restart left the executor briefly able to
  reach the cloud metadata service (instance credentials on a cloud VM).
  The executor now has a static address, the fence is applied during
  deploy, and the network is pinned IPv4-only.
- **A script can no longer fill the host disk.** The executor runs
  read-only with a bounded tmpfs for every writable path; previously
  only the scratch dir was capped and a loop writing to /tmp could take
  the box down.
- **Orphaned script processes are killed after each run** (a script
  could previously escape the timeout kill with os.setsid and leave a
  process running).
- **The scripts off-switch now reaches the claimer**, and the executor
  refuses to run as root if its unprivileged uid is misconfigured rather
  than silently un-sandboxing.
- **Feedback rate limiting no longer trusts a spoofable header.** The
  client IP is read from the real proxied position, and Caddy is
  configured to sanitise forwarding headers. Previously a client could
  rotate X-Forwarded-For to bypass the limit. OGC link documents are now
  built from the configured base URL rather than a spoofable Host header.

### Fixed

- **CSV export no longer silently stops at 100,000 rows.** It streams
  the whole layer like the GeoParquet export already did; a large export
  was quietly truncated before.

### Notes for operators

- No action required for a deployment that leaves scripts off. If you run
  scripts, redeploy so the executor picks up the read-only and
  static-IP configuration, and confirm the egress fence units are
  installed (docs/scripts.md).

## [0.9.12] - 2026-08-09

Fixes two things that made the scripts feature unusable in practice.
Safe upgrade, no database changes.

### Fixed

- **Turning scripts on did nothing.** `PORTAL_SCRIPTS_ENABLED` was named
  in a comment in the compose file and referenced by the docs, but was
  never passed to any service. Setting it left the portal reporting the
  feature as off, with nothing to explain why. It now reaches portal-api
  and portal-worker, which are the two that read it.
- **Notebooks ran as Python.** The claimer detected a notebook and the
  executor knew how to run one, but the request between them dropped the
  format, so every notebook failed on the first line of its own JSON.
- **The script egress fence could stop the API from starting.** It was
  scoped to the whole script network, which portal-api is also on, so
  the API inherited a fence meant for user code and hung on boot with no
  error. It now applies to the executor's own address.

## [0.9.11] - 2026-08-08

v0.9.10 did not start and was never live anywhere. Use this instead.

### Fixed

- **v0.9.10 hung on boot.** Both API replicas mapped every route,
  logged leader election, and then stopped before listening, with no
  error. The scheduling module for scripts imported a fifth
  `ScheduleModule.forRoot()` to reach Nest's scheduler registry; the
  registry was never needed, since the service already owns its jobs,
  so the import is gone. Everything in 0.9.10 is otherwise unchanged
  and is listed below.

## [0.9.10] - 2026-08-08

**Withdrawn: this release does not boot. Use 0.9.11.**

Scheduled scripts and notebooks, a much larger Python client, and real
documentation for both. Everything new is off unless you turn it on, so
a deployment that ignores scripts is unaffected. One additive database
column; safe upgrade.

### Added

- **Scripts run on a schedule.** Hourly, daily, weekly, or monthly, set
  on the item. Structured fields rather than a cron expression. A
  scheduled run acts as the item's owner, not whoever last edited the
  schedule, and a run that arrives while the previous one is still
  going is recorded as skipped rather than dropped, so a script slower
  than its own schedule looks like one.
- **Jupyter notebooks run.** Upload a `.ipynb` and the portal executes
  it head-lessly with papermill, keeping the executed copy with its
  output on the run, including when the run fails. Charts appear
  inline. There is still no browser kernel and there is not going to
  be one; authoring belongs in the editor you already have.
- **`SCRIPT_EGRESS=portal-only`.** Drops a script's internet access
  while keeping the whole portal API, which is what makes it safe to
  offer script authoring to people you do not know.
- **Python client 0.6.0**, from ten methods to thirty-five: file
  import with replace, export to GeoParquet/CSV/GeoJSON, layer
  creation, feature attachments, sharing, delete and restore,
  calculate-field, server-side geoprocessing through derived layers,
  and geocoding.
- **Documentation for the automation surface.** New help pages for the
  Python client, scripts, and the HTTP API, with worked examples, and
  a link to them from the help landing page, which previously pointed
  at none of it.

### Fixed

- **`find_items(query=...)` in the Python client never filtered.** It
  sent the wrong parameter name, the portal ignored it, and every
  search returned an unfiltered list of the first `limit` items while
  looking like it had worked.
- **A script could reach the host and the cloud metadata service.**
  Container isolation stopped it reaching postgres, minio, and
  keycloak, but not `169.254.169.254`, which on a cloud VM serves the
  instance's credentials. `infra/script-net-firewall.sh` and its
  systemd units close that; installing them is now part of turning
  scripts on. Scratch space is also capped, which it was not: CPU,
  memory, and processes were limited while a script could fill the
  host disk.
- **The nightly demo reset could abort and leave the stack down.**
  Three causes: a service behind a compose profile was invisible to
  the stop list, `CONNECTION LIMIT 0` does not apply to superusers so
  the reconnect guard did nothing, and nothing brought services back
  when a step failed. The reset now derives what to stop, blocks
  connections in a way that works, and restores service on any
  failure.

### Notes for operators

- If you enable scripts, install the egress fence units. See
  [docs/scripts.md](./docs/scripts.md#turning-it-on). On a cloud VM
  this is a real exposure, not a precaution.
- `SCRIPT_EGRESS` defaults to `open`, which is the existing behaviour.

## [0.9.9] - 2026-08-05

A follow-up to 0.9.8 that makes reading a large layer from a script
actually work. Safe upgrade, no database changes.

### Added

- **Paging on layer reads.** `/features` and `/geojson` now accept
  `limit` and `cursor` and report where the next page starts. Reads
  page over stable feature ids rather than an offset, so edits made
  while you are reading cannot cause a feature to be skipped or
  returned twice. Public layers support the same, so anonymous reads
  can be bounded too. Requests without either parameter behave exactly
  as before.

### Fixed

- The Python client's `iter_features()` did not page. It asked the
  portal for one page, the portal had no way to give it one, and the
  whole layer came back in a single response. On a big enough layer
  the read was also silently capped, so a script could quietly process
  only part of its data. It now pages properly and holds one page in
  memory at a time.

## [0.9.8] - 2026-08-05

A safe upgrade from 0.9.7, and the first release with a way to reach
the portal from outside a browser.

**Upgrade note:** this release adds a database table (`api_key`).
Migrations run automatically on API boot as usual, but if you keep a
golden snapshot for demo resets, refresh it after upgrading.

### Added

- **API keys** (#219). Create a key at Profile -> API keys and use it
  as a bearer token from scripts, notebooks, scheduled jobs, or CI.
  A key acts as the person who created it, so sharing rules and
  geographic limits apply exactly as they do in the browser. Keys can
  be marked read-only, can be given an expiry, and are never accepted
  on admin endpoints or for managing other keys. Tokens are stored as
  a one-way hash and shown only once.
- **A Python client** (#220), in `clients/python`. Connect with an API
  key, read a layer as GeoJSON, and write features back, with
  automatic batching under the portal's per-request limit. One
  dependency.

### Fixed

- The MCP server no longer asks you to copy a session token out of
  browser developer tools. Use a read-only API key instead, which does
  not expire mid-session.
- Documentation described personal access tokens that had never been
  implemented. It now describes what actually ships.

## [0.9.7] - 2026-08-03

A safe upgrade from 0.9.6. Full-resolution terrain derives at any
extent, a terrain on/off toggle, and two visibility fixes.

### Added

- Chunked elevation processing (#208). Hillshade, elevation, and
  height-above-ground layers no longer hit the fixed size cap: any
  area builds at full resolution in bounded-memory chunks that
  combine into one seamless surface. Builds that cannot finish
  inside the server's time budget are refused up front with an
  estimate (operator-tunable GRID_* settings), and the building
  state reports real chunk progress.
- 3D on and off is now a toggle that keeps your elevation stack.
  Turning 3D off just flattens the view; the surfaces and their
  ordering are exactly as you left them when you turn it back on.
- The admin housekeeping page gains a "Broken references" card
  (#217): items pointing at other items that no longer exist (or
  sit in the trash) are listed with links, instead of rendering as
  silent holes in maps.

### Fixed

- An expired sign-in no longer shows the signed-in navigation. The
  portal chrome now follows the same session truth as the header
  and banner, so a dead session sees the public page with a sign-in
  prompt rather than a sidebar full of links that would not work.
- A manual golden snapshot no longer leaves the demo's tester
  workspace unassigned until the next nightly reset.

## [0.9.6] - 2026-08-03

A safe upgrade from 0.9.5. Multi-image imagery mosaics, and a
seeder fix that keeps sample-content references stable.

### Added

- Imagery mosaic (#199). Pick several aerial images in one upload
  (or "Add more images" on an existing imagery layer) and the
  portal combines them server-side into one seamless layer. Where
  images overlap, the most recently added wins. The source images
  are kept, so coverage can grow later without re-uploading
  anything; adding images re-composes over the full set. Builds
  are estimated before a byte uploads and refused when they cannot
  finish inside the server's job window (operator-tunable MOSAIC_*
  settings); a failed or partial upload can be retried without
  re-transferring what already made it.

### Changed

- The 3D terrain stack moved out of the basemap menu into its own
  collapsible section at the bottom of the map's layers panel.
  Terrain affects every layer, not just the basemap, and its
  top-wins ordering now reads exactly like the layer list above
  it. The basemap menu is basemaps only again.

### Fixed

- Sample-content items now get the same id every time they are
  seeded (#217). Previously a purged sample item came back under a
  new id, and any hand-built map referencing it silently lost that
  layer. Existing items keep their current ids.

## [0.9.5] - 2026-08-02

A safe upgrade from 0.9.4. Maps can now compose several elevation
layers into one terrain surface.

### Added

- Elevation mosaic (#211). A map's 3D terrain is now an ordered
  STACK of elevation layers instead of a single pick. The server
  composes terrain tiles per pixel across the stack, so two lidar
  surveys that cover different areas both extrude in the same map,
  and where surveys overlap the one nearer the top of the list
  wins. A single-entry stack keeps the existing in-browser path and
  costs the server nothing. Works in saved maps and scratch maps,
  signed in and anonymous.
- Layers remember their ground truth (#211). Derived layers
  (hillshade, steepness, visibility) and point clouds carry a
  reference to their matching elevation layer. Adding one to a map
  offers to bring that terrain along, and a layer's menu gains
  "Use this layer's elevation", which adds its elevation layer to
  the map's terrain stack.
- The elevation profile tool follows the terrain stack, sampling
  the same surface the map is standing on.

### Changed

- The point cloud page's derive section is now called "Elevation
  and shading" and groups its actions more clearly (#212).

### Internal

- First Playwright end-to-end suite: an e2e workspace with 11
  anonymous-path specs, plus a daily production smoke workflow.
- Terrain tiles ride the shared tile cache with the same overload
  backoff as vector tiles; the COG reads go through GDAL's /vsis3
  directly against MinIO.

## [0.9.4] - 2026-08-02

A safe upgrade from 0.9.3. Lidar ingest hardening, honest test
coverage, and small trust fixes.

### Fixed

- Multi-tile lidar uploads no longer lose everything to one bad
  round-trip. Tiles upload three at a time with automatic retry on
  transient failures; a tile that still fails is reported by name,
  and you can retry just the failures or start the merge with what
  made it and add the rest later.
- A point-cloud worker restart no longer leaves an interrupted
  merge's partial downloads on the scratch disk. The worker sweeps
  abandoned job directories at startup, keyed on the job table's own
  liveness, so a crash loop cannot ratchet the volume toward full.
- The portal now ships a favicon and Apple touch icons, so browsers
  and link previews stop receiving 404s for them.

### Added

- Merges are estimated before they start. The upload panel shows
  "N tiles, M GB, roughly H hours" before you commit gigabytes, a
  merge that cannot finish inside the server's time budget is
  refused up front with advice instead of dying at the timeout
  hours later, and the building state shows the estimate. The rates
  are operator-tunable and re-derivable from each completed merge's
  logged stats.
- The install doctor reports point-cloud scratch capacity against
  the merge sizing rule, and the deployment guide documents how to
  size the disk.

### Internal

- The PostGIS-backed engine and search-index test suites now run in
  CI against a real database through the production driver adapter,
  with a guard that fails the build if they would silently skip.
  Reverting the v0.9.3 feature-insert fix now turns CI red, which is
  the property that was missing when it shipped broken.

## [0.9.3] - 2026-07-30

A safe upgrade from 0.9.2. Nothing here requires a configuration
change: the additions are demo and operator tooling that stays off
unless you turn it on.

### Fixed

- Saving features works again. The advisory lock the write path takes
  asked PostgreSQL for rows from a function that returns nothing, and
  the database driver could not deserialize that, so the transaction
  rolled back. Every insert path was affected: form submissions,
  imports, OpenStreetMap saves, and sample data seeding.
- A portal whose sign-in has expired no longer presents itself as
  signed in. The header showed a name and avatar while the API had
  already downgraded the same session to anonymous, so private items
  quietly disappeared with no explanation. The header now offers Sign
  in, matching the banner that was already there.
- `infra/deploy.sh` parses `.env.prod` instead of sourcing it through
  bash. Sourcing expanded the values, so anything containing a dollar
  sign (a bcrypt hash, for one) silently became something else, and a
  secrets file was arbitrary code in a root deploy. Parsing follows
  the same rules `docker compose --env-file` uses, so the scripts and
  compose always agree. The golden snapshot and restore scripts use
  the same loader.

### Security

- The bundled `pmtiles` binary is built against golang.org/x/text
  0.39.0, past CVE-2026-56852. Upstream still pins the vulnerable
  version, so the image build upgrades the dependency itself and
  asserts the result.

### Added

- Optional traffic analytics for a public demo deployment: Caddy
  access logs and Keycloak login events collected into a SQLite store
  outside the nightly reset, rendered as a static dashboard at
  `/_stats` behind basic auth. Off by default. `STATS_USER`,
  `STATS_HASH`, `CADDY_LOG_DIR` and `ANALYTICS_DIR` are documented in
  `infra/.env.prod.example`; the default credentials cannot
  authenticate, so an untouched deployment exposes nothing.
- A demo sign-in theme that lists the shared tester accounts, and
  seeding that gives those testers an owned and shared workspace after
  each nightly reset. Both are demo-instance tooling.

## [0.9.2] - 2026-07-26

### Added

- The deployed version now shows on the landing page footer and at the
  bottom of the signed-in user menu, linking to that release's notes.
  Deploys stamp the exact ref (a release tag, or a describe string for
  between-releases builds), and /api/portal-info reports the same
  value for API clients.

## [0.9.1] - 2026-07-26

### Fixed

- The trash listing now serializes the lean owner projection like the
  live list and the detail read. The pre-snapshot demo purge keys its
  keep-or-purge decision on the owner and correctly refused to run
  against rows without one, which blocked the golden refresh after the
  v0.9.0 deploy.
- The purge script requests the API's real page cap instead of a
  parameter that never existed, and documents the fail-safe direction
  when an org outgrows one page.

## [0.9.0] - 2026-07-26

The first tagged release. GratisGIS has been developed in the open on
`main` until now; from this release forward the installer and the
deploy script track release tags, and
[docs/UPGRADING.md](./docs/UPGRADING.md) describes how self-hosters
move between them.

### Added

Everything is new in a first release. What ships, briefly:

- The portal: organizations, users, groups, folders, an item catalog,
  and sharing with row, column, and geographic limits, on top of an
  append-only observation-log engine with Cedar geometry-aware
  authorization.
- Web maps authored on PostGIS-backed data layers with vector tile
  rendering, drawings, scratch maps, live PostgreSQL/PostGIS
  connections, and print/PDF layouts.
- Forms and field data collection: form authoring, submissions, and an
  offline-capable field PWA.
- Web apps: viewer, editor, and custom widget apps built in the App
  Builder, with seeded app and print templates.
- Analysis: derived-layer tools, a visual tool builder with OSM as a
  first-class source, an in-browser analyze panel, and a server-side
  analysis workbench (contours, viewshed, steepness, height above
  ground, elevation profiles, SAM-assisted outline capture).
- 3D: COPC point cloud upload, merging, and streaming, plus terrain
  built from lidar elevation layers.
- Interoperability: OGC API Features, Tiles, Styles, and Records under
  `/api/public/ogc`; GeoParquet import and export; an ArcGIS Online
  content importer and Esri WebMap JSON import/export; an MCP server
  (`apps/portal-mcp`). A QGIS plugin lives in its own repository.
- Operations: single-host Docker Compose deployment with a one-command
  installer, guided setup, health checks, admin backup and restore,
  five UI languages, and one-click sample data.

### Changed

- `infra/install.sh` and `infra/deploy.sh` now check out the newest
  release tag by default instead of tracking `main`. Setting `GG_REF`
  overrides the choice with a tag, branch, or commit sha.
- Breaking: `GET /api/items` now returns the narrow item shape by
  default and paginates (default page 500, hard cap 1000). Pass
  `full=1` for full `data_json` payloads and page with `limit` and
  `offset`.
- The service worker replays queued field edits through one offline
  queue with Background Sync, trims the runtime tile cache, and purges
  per-user caches on sign-out.
- Observation partition maintenance runs on a schedule inside
  Postgres (the pg_partman background worker), and premade future
  partitions drop from 24 to 4, cutting how many partitions each hot
  query probes.
- Infrastructure hardening: deploys, golden snapshots, restores, and
  the nightly demo reset share one lock; snapshot and restore verify
  their artifacts before any destructive step; dependent services wait
  on a Keycloak healthcheck; container memory budgets are sized to the
  reference 8 GB box.

### Fixed

- Ghost features: filtered reads (vector tiles, feature search, the
  geocoder, derived layers, bbox and clip reads, exports) now collapse
  each feature to its latest version before applying filters, so
  deleted and superseded versions no longer resurface.
- Retried feature creates that carry a client-supplied id are
  recognized and deduplicated under an advisory lock instead of
  inserting duplicate features.
- Raster protocols (PMTiles, COG) are re-asserted at map init rather
  than trusted from a cached flag, and production web builds use
  webpack, ending the dual maplibre-instance tile failures.
- OGC API Features paging emits `next` links again and no longer
  reports a misleading `numberMatched`.
- Imports: replace-mode truncation runs inside the COPY transaction so
  a failed replace rolls back; stale-job recovery runs periodically;
  cancelled jobs stop reporting phantom inserted rows.
- Point clouds: merge timeouts are configurable, scratch space is
  checked up front, worker output no longer deadlocks on a full pipe,
  and concurrent API writes are no longer clobbered.
- Analysis jobs carry a heartbeat and a reclaim sweep, so a killed
  worker no longer strands jobs as running forever, and queued or
  running jobs can be cancelled.
- Housekeeping gained a reconciliation sweep that removes orphaned
  uploads left in object storage by crashed jobs.
- Feature search and the geocoder can run on per-field trigram indexes
  (admin rebuild action) instead of full scans.
- Folder edits can send an optimistic-concurrency precondition and get
  a 409 instead of silently overwriting a concurrent save.
- Map: terrain rebuilds when a different DEM is picked, drawings
  survive basemap swaps, vector and GeoJSON sources keep their caches
  across style-only changes (no blink on opacity drags), and assorted
  popup, selection, and refetch races are fixed.
- Sessions: a failed token refresh is treated as signed out, so public
  pages fall back to the anonymous view instead of erroring.

### Security

- SSRF hardening: server-side fetches of user-supplied URLs
  (thumbnails, geocoding, the ArcGIS Online importer) revalidate every
  redirect hop and block internal address ranges.
- Stored XSS closed: uploaded SVGs are served as attachments, response
  disposition derives from the actually served content type, and
  serves carry `nosniff`.
- Object storage keys for tile layers and feature attachments are
  pinned to their expected prefixes, and serving reads by key through
  the S3 SDK instead of stored URLs.
- Cross-organization gaps closed in group administration, comment
  editing and deletion, and feature attachments.
- Zip ingestion runs in-process with traversal and symlink rejection,
  decompression and entry caps, and per-entry CRC checks.
- The web proxy rejects dot segments before allowlist matching.
- The Keycloak master realm is blocked at the edge, the materialized
  realm import file is no longer world-readable, and a root
  `.dockerignore` keeps secrets out of image build contexts.
- Dependency updates for published CVEs: Next.js 16.2.11, next-auth
  4.24.15, sharp, fast-uri, postcss, brace-expansion, tar, and the
  `@hono/node-server` override.

[1.5.0]: https://github.com/palavido-dev/gratis-gis/releases/tag/v1.5.0
[1.4.3]: https://github.com/palavido-dev/gratis-gis/releases/tag/v1.4.3
[1.4.2]: https://github.com/palavido-dev/gratis-gis/releases/tag/v1.4.2
[1.4.1]: https://github.com/palavido-dev/gratis-gis/releases/tag/v1.4.1
[1.4.0]: https://github.com/palavido-dev/gratis-gis/releases/tag/v1.4.0
[1.3.0]: https://github.com/palavido-dev/gratis-gis/releases/tag/v1.3.0
[1.2.0]: https://github.com/palavido-dev/gratis-gis/releases/tag/v1.2.0
[1.1.0]: https://github.com/palavido-dev/gratis-gis/releases/tag/v1.1.0
[1.0.0]: https://github.com/palavido-dev/gratis-gis/releases/tag/v1.0.0
[0.9.2]: https://github.com/palavido-dev/gratis-gis/releases/tag/v0.9.2
[0.9.1]: https://github.com/palavido-dev/gratis-gis/releases/tag/v0.9.1
[0.9.0]: https://github.com/palavido-dev/gratis-gis/releases/tag/v0.9.0

