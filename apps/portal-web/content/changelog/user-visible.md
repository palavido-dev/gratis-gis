# What's new

User-visible changes shipped to GratisGIS. Plain-English summaries
only; one entry per notable feature. Add new entries at the top.

Format:

- Optional release banner (Keep a Changelog style), once per tagged
  release: `## [0.9.120] - 2026-10-28`. Entries below inherit that
  version until the next banner or `## [earlier]` (clears the stamp
  for pre-version history). The landing card and `/whats-new`
  history page group by these banners.
- Each feature: `## YYYY-MM-DD - Short feature name` on one line,
  then one short paragraph of plain-English description.

This file is loaded by the public landing page (five newest) and
the full `/whats-new` history at runtime, so keep entries short and
accessible. Anything that reads like a developer release note
("Refactored the X service") doesn't belong here. Prefer starting a
new release banner when cutting a version tag.

<!-- entries below this line are surfaced on the public landing page -->

## [2.8.0] - 2027-01-02

## 2027-01-02 - Paths, areas, features and routes in forms
A form can now ask for a path or an area drawn on the map, an area around a point, a feature of another layer, or a route between stops, in the web form and on the Android and iPhone apps. Small uploads also no longer use up a person's upload places, which could refuse every later import until the server restarted, and two people on one map keep both their changes to a shared drawing.

## [2.7.5] - 2026-12-31

## 2026-12-31 - A security update to the WebSocket library
This update moves the ws library to 8.23.4, which fixes a memory exhaustion problem (GHSA-rx28-c24h-x234). Upgrading is recommended. There is nothing to change.

## [2.7.4] - 2026-12-30

## 2026-12-30 - The sign-in redirect address shows in full
Admin > Sign-in shows the full redirect address to copy into Microsoft or Google. Since 2.7.0 it was shown without its host, so a new method could not be set up by copying it. The group list in the roles step is also easier to use, and it shows the names of saved groups when the group lookup is set up. If you already typed the right address by hand, there is nothing to change.

## [2.7.3] - 2026-12-30

## 2026-12-30 - Sign-in without an email, Z imports, and the provider check
A person whose identity provider sends no email address can sign in without typing one. Files with heights, such as a KML from Google Earth, import again. The check that cuts off a person disabled at the sign-in provider now works (it did not in 2.7.0 to 2.7.2), and the sign-in page has official Microsoft and Google buttons. Updating is recommended.

## [2.7.2] - 2026-12-29

## 2026-12-29 - Data collection pages open again
The web page of a data collection failed to open in 2.7.0 and 2.7.1. It opens again. Response emails also show location answers as readable text. Updating is recommended.

## [2.7.1] - 2026-12-29

## 2026-12-29 - Map books and prints say which layers they leave off
A map book or a print now tells you which layers it leaves off because the map only shows them at certain zoom levels. New forms start with their item's title, and the Organization settings page no longer shows an error. Tightened a few access checks. Updating is recommended.

## [2.7.0] - 2026-12-28

## 2026-12-28 - More question types on the phone
With the next Android and iPhone app releases, forms can be answered with sketches, image hotspots, ranking, pictures, video, grids, consent, name and address questions. Path, area and route questions still wait for a later release.

## 2026-12-28 - Sign-in settings in four steps
Admin sign-in is rebuilt as four steps, with view, edit and remove for a saved method. Your own web address and embed sites moved to a new Addresses page, and every admin has an Organization settings page.

## 2026-12-28 - Require your identity provider
An install for one organization can require everyone to sign in through its identity provider, with a named emergency admin who can still use a password. Portal sign-in pages now appear in the person's language.

## 2026-12-28 - Run on your own Azure
A reference template and guides for running a self-hosted portal on Azure, with a database that lives outside the portal server, backups to Azure storage, and logs for security tools.

## 2026-12-28 - Clearer data collection page
The data collection page follows the order people use it and shows what crews can do on each layer. A new collection lends editing only on the map layers marked editable.


## 2026-12-24 - Copy confirmation for screen readers

Screen readers now announce when an icon-only copy action succeeds.

## 2026-12-24 - One main landmark in What's new

Screen-reader users now find one main content landmark on the release history page, whether they are signed in or not.

## 2026-12-24 - Phone forms say what they cannot ask

When a form has a required question the phone cannot answer yet, the Android and iPhone apps now say so as soon as the form opens and name the question, so nobody fills in a whole form first. If an optional question the phone cannot answer is left out, the confirmation after Submit names it as left blank.

## 2026-12-23 - Sliders and ratings in the phone apps

The Android and iPhone field apps can now answer slider, rating, likert and 0 to 10 scale questions, so a question like "How much ground does it cover, in percent" no longer waits for a computer. A wrong portal address on the sign-in screen now gets a plain message instead of a technical error, and the Android form for a collection without a map has a single Back button.

## [2.6.3] - 2026-12-27

## 2026-12-27 - Collection map layers wait for the owner
When someone who manages a data collection saves its settings, the map layers the owner approved stay as they were. A layer added to the collection's map since then stays closed to collectors until the owner saves the collection. Upgrade recommended.

## [2.6.2] - 2026-12-24

## 2026-12-24 - Photos from every form are accepted
A photo, signature, audio clip or file that a form asks for, such as the photos on the Invasive Species Sighting form, is no longer refused when it reaches the portal after its record. Photos already stuck on a phone go through when you tap Retry once the portal is updated.

## [2.6.1] - 2026-12-24

## 2026-12-24 - Safer PostGIS Live connections
The portal now connects a PostGIS Live database only to an address it has checked, every time the connection opens. A saved connection whose host points at an address the portal may not use stops and tells you what to change. Testing a connection is limited to 6 a minute for each person.

## [2.6.0] - 2026-12-22

## 2026-12-22 - Trace a water, sewer or storm network
Add a Network item and the portal shows what is connected, which valves to close to shut off a main, who loses service, and totals for a column. The Android and iPhone apps can trace on the phone, offline.

## 2026-12-22 - Talk to the field app
In the Android and iPhone apps you can speak answers into a form, or run a hands-free session that places points by voice.

## 2026-12-22 - Save unsent records to a file
If records or photos have been stuck on a phone for over an hour, the Outbox can save them to a file, and the portal can add them back later without doubling anything.

## [2.5.0] - 2026-12-19

## 2026-12-19 - Tap mode in the field apps
A collection owner can set up tap buttons. In the Android and iOS apps, one tap saves a point at your location with the button's values, and Undo is right there if you tapped by mistake.

## 2026-12-19 - Open a collection from a link or QR code
The portal gives each collection a link and a QR code that open it in the field app. The apps also scan a code from the sign-in screen and remember the portals you use.

## 2026-12-19 - Confirm the location, and choose how the outbox sends
A collection can ask you to confirm the location after you capture it. After saving, an Undo bar appears, and you choose whether records send right away, every few minutes, or only when you press Sync now.

## 2026-12-17 - Use your layers in QGIS and ArcGIS Pro
Data layers can be added to desktop GIS as WMTS, WFS or WMS services, and a map can be added as a WMS. QGIS can edit a layer through WFS-T. The same sharing rules apply.

## [2.4.0] - 2026-12-13

## 2026-12-13 - Share a collection to let people collect
Sharing a data collection is now enough for people to add records with it. A new Manage share controls who can change fields and settings.

## 2026-12-13 - Imagery basemaps offline
Pick which imagery basemaps an offline area saves, change them later, and use them in the field with no signal.

## 2026-12-13 - Collect from the symbol you want
The field apps list a row for each symbol, such as each barrier type. Tap one and the form starts with that value filled in.

## 2026-12-13 - Clearer field maps
Larger labels, sharper markers, a legend of classes under each layer, and a list to choose from when features overlap.

## 2026-12-13 - More from What's Here
Travel time reports have a band table, and a report can group by two fields.

## [2.3.0] - 2026-12-12

## 2026-12-12 - Map books
Make a printable PDF map book from a map. Pick what the pages cover (the screen, around a layer, one page for each feature, or along a line) and get a cover, an overview map, a scale bar, a north arrow and an index of names with their pages.

## 2026-12-12 - Faster dashboards on large layers
The numbers on a dashboard are now worked out from a table of each feature's current state, so a dashboard over hundreds of thousands of features opens faster.

## 2026-12-12 - Get street map data from the portal
Admins can draw an area on a map, check how big it is, and have the server download just that part of the street map, instead of using the command line.

## 2026-12-12 - One place to add photos on a form
When a form has a photo question, that is where photos are added, in the browser and in the iOS and Android apps. Photos a record already has are still listed, and can be deleted.

## [2.2.0] - 2026-12-10

## 2026-12-10 - Big tile files
A tile layer can now be a very large file. Browser uploads go up in parts and pick up where they left off after a dropped connection, and Admin, Import a big tile file brings in a file that is already in a folder on the server. Replacing a tile layer's file removes the old one.

## 2026-12-10 - Travel time areas for every place in a layer
Analyze has a new option that draws driving, walking or cycling areas around up to 200 places in a layer, from or toward each place, and saves them as one new layer. It runs in the background, so you can close the page. You can also type an exact number of minutes in What's Here.

## 2026-12-10 - Invite people by e-mail, and a Guest role
Admins can invite people by e-mail. A new Guest role sees only what is shared with them.

## 2026-12-10 - Place an image on the map
Match a few points on a scanned map or picture to places on the map, and use the result as an image layer.

## 2026-12-10 - Ask an assistant about your data
An optional assistant can answer questions about your layers, and with the switch on in Admin, AI you can connect Claude or ChatGPT to the portal. Creating layers and editing data by assistant are separate switches, and every edit waits for a person to approve it. All of it is off by default.

## 2026-12-10 - Delete photos in the Android app (beta)
In the Android app (beta) you can delete a photo a record already has, from the photo viewer or the edit form. Offline, it is deleted when the phone reconnects, and the portal applies the collection's editing time limit.

## 2026-12-10 - Android (beta): list the records in the map view
A List button on the map opens a sheet with the records in view, with search, sorting, and Zoom, Details and Navigate.

## 2026-12-10 - Broken basemaps removed

Positron, Voyager, Dark matter and USGS Imagery Topo are gone from the basemap list. Carto now covers its tiles with an "API key required" message and USGS retired Imagery Topo, so they only showed blank or watermarked maps. Maps that used them now show OpenStreetMap. You can still add your own Carto or other keyed basemap under Basemaps.

## [2.1.1] - 2026-12-06

## 2026-12-06 - Purge orphaned uploads could delete form photos
Admin, Housekeeping, Purge orphaned uploads could delete photos that field workers took on the map and saved with a feature. This is fixed. If you are on any version before 2.1.1, upgrade before using Purge. Organization archives and exports now include those photos as well.

## [2.1.0] - 2026-12-03

## 2026-12-03 - Sign in with your own identity provider
Admins can add an existing sign-in service, such as Microsoft Entra ID, Okta, Google Workspace or Authentik, from Admin, Security. Paste the provider's address and the form fills in the sign-in addresses, and you choose whether new people start as Viewers or Contributors. A new guide walks through each provider.

## 2026-12-03 - Limit how long collectors can edit their own records
Data collections have a new Editing your own records setting. When a collector can only change their own records, they can now change or delete them for 30 days after the portal receives them (you can pick 1, 7, 90 days, a year, or no limit). Existing data collections start at 30 days, so raise it if your collectors revise older records.

## 2026-12-03 - Android field app: still in testing
The Android field app is not released yet, but it is in testing and has come a long way. It now looks and moves like the field web app: Collections is the home screen, the map has a proper header with sync and offline chips, and everything is larger and easier to read in sun. It also supports repeating groups, signatures, barcodes, audio and files in forms, editing and moving features on the map, offline areas, external GPS receivers and a GPX track log.

## 2026-12-03 - Sample data layers open again
Opening a sample data layer could fail with an error about reading "slice". They open normally now.

## [2.0.2] - 2026-12-02

## 2026-12-02 - Backups restore completely
Restoring a backup that includes feature edits now loads every row. Before, a restore could stop partway on an install that had edits, and the nightly reset of a demo server could end up with an empty edit history. Backups taken on a portal that began before 2.0 also restore now, even though the newer database no longer includes an old address-lookup add-on.

## [2.0.1] - 2026-12-02

## 2026-12-02 - Every block says what it is in the app builder
In the app builder, each block on the canvas now shows its type and title all the time, not only when you hover over it or select it. A block that still needs a data source says which kind it is, for example "Indicator: needs a source", so a layout of unfinished blocks is no longer a row of identical boxes.

## [2.0.0] - 2026-12-01

## 2026-11-25 - Place features with a centre pin, and snap
In the field app the form opens straight away and a pin sits in the middle of the map. A new point is Not set until Add point puts it under the pin, and Update point moves it there again; a line or polygon gets each vertex with Add vertex, Update vertex moves the last one, and the form shows its length or area. Tap Locate and the pin follows your GPS. New points and vertices snap onto the features already on the map, and you can turn snapping off in the ⋮ menu.

## 2026-11-24 - Encrypted off-site backups
Backups can now be copied to storage at another provider, such as Backblaze B2, Cloudflare R2, AWS S3 or Hetzner, encrypted to a key only you hold: your portal can make the copies but cannot read them. You make the key on your own computer and keep it with its passphrase; lose both and the copies cannot be opened by anyone. A new Test latest backup button checks that the newest backup really restores, and a script brings a portal back on a new server from the off-site copy and your key, showing which copy it will use and asking before it changes anything. If the key is ever changed, every admin who runs the portal is told. Every copy is also signed by your portal: add its verify key, shown on the Backup page, to your key file, and a restore checks that a copy was really made by your portal before it changes anything. If a copy cannot be fully checked, the restore says what was and was not checked, and goes on only when you confirm that kind of copy by name.

## 2026-11-24 - Apps from templates with items you cannot open
Making an app from a saved template no longer fails when the template uses items you cannot open. The app is made without them and lists what was left out.

## 2026-11-24 - Save as works on maps with items you cannot open
Saving a copy of a map no longer fails when the map uses items you cannot open. The copy is made without them, and the dialog lists what was left out before you open it.

## [1.7.0] - 2026-11-23

## 2026-11-23 - Reports for each feature or form submission
Report templates are here. Write a document with field placeholders, expressions and photos, preview it, and download a PDF with one report per feature or form submission, like an inspection report.

## 2026-11-23 - Bring ArcGIS Online users and groups over
The ArcGIS Online importer can now create accounts for your organization's members, recreate groups with their members, and share imported items with the same groups.

## 2026-11-23 - Connect a GNSS receiver in the field app
The field app can now connect to a Bluetooth or USB GNSS receiver in Chrome. It shows the fix type, satellites and accuracy, and fills Field Maps style columns such as fix type, satellites, DOP and correction age on new points.

## 2026-11-23 - Field Maps maps import ready for crews
The ArcGIS Online importer now turns a web map set up for Field Maps into a data collection. Each layer's Field Maps form becomes a form with its groups, labels and show or required rules, and offline map areas become offline areas.

## 2026-11-23 - Expressions that work like Arcade
Expressions now handle dates, lists and IN, and can look up related records, count features nearby or find the nearest one. Add them to a map layer as fields for labels and popups, convert Arcade with one button, and they keep working offline in the field app.

## 2026-11-20 - Measurements you can move, size and keep
Measure now labels each side and the area right on the map. Drag a finished measurement to move or reshape it, type an exact size like 10 acres, and save it to markup with its labels.

## 2026-11-19 - A field app that reads like a phone app
The field app now uses your phone's own font, bigger text, cleaner greys and a brighter teal for buttons, so it is easier to read outside. The deployment list opens like a native app, with a large title and thumbnails.

## 2026-11-19 - Collect and Locate within thumb reach
In the field app, Locate now sits right above the + button in the bottom corner, so you can collect and find yourself with one hand. Layers sits at the top of the same stack. Left-handed? Turn on "Collect and locate buttons on the left" in the More menu.

## 2026-11-19 - Field app is easier to read and use one-handed
Bigger text across the field screens, a bolder count of edits waiting to sync, and the Submit button now sits at the bottom of the form where your thumb can reach it.

## 2026-11-19 - Field forms ask for the location once
In the field app, the point you place on the map is the location. A form's own location question is now hidden there, so crews no longer pick the spot twice.

## 2026-11-17 - Help is easier to browse
The help home page now leads with task cards (new here, publish, collect, analyze, build apps, automate, admin). The sidebar stays collapsed until you open a section, and Analysis / Items are grouped by job instead of one long flat list.

## 2026-11-17 - Help pages show the real UI
Getting started, form designer, map and data layer detail, and the analysis recipe steps (Buffer, Clip, and the other guided tools) now include screenshots of the live portal instead of wireframe drawings.

## [1.6.0] - 2026-11-13

## 2026-11-13 - A new look, and tighter sharing
GratisGIS has a new logo and brand colour. Printed maps now include your private and organization layers. Turning off editing on a layer now really stops shared editors, share lists are visible only to owners and admins, and dozens of smaller improvements land across forms, maps, apps and the Android app.

## [1.5.0] - 2026-11-12

## 2026-11-12 - A tighter, more reliable GratisGIS
This release finishes a full review of the code. Offline edits are no longer lost or sent twice, field maps sync more reliably on weak signal, Viewer apps open large layers quickly by drawing them from map tiles, printed maps match the screen, and hundreds of smaller problems across maps, forms, apps and admin pages are fixed.

## [1.4.3] - 2026-11-12

## 2026-11-12 - Safer editing and a security update
Clicking a second feature while an edit form is open now shows that feature's own values instead of saving the first one's onto it, and table edits always land on the row you changed. Offline edits keep the feature's real shape. This release also closes several security gaps found in a full review.

## [1.4.2] - 2026-11-11

## 2026-11-11 - Permanently deleting large layers works
Permanently deleting a data layer from Recently deleted failed for large layers and left their data behind. It now finishes, however big the layer is.

## [1.4.1] - 2026-11-10

## 2026-11-10 - File imports work again
In 1.4.0, importing a file from the new item wizard failed with "The portal API could not be reached" right after the upload finished. Imports, exports and backup restores now go through again.

## [1.4.0] - 2026-11-10

## 2026-11-10 - Upload files of any size
Imports go straight to storage in parts, so multi-gigabyte files upload from the browser. If the connection drops or the tab closes, pick the same file again and the upload picks up where it stopped. The only limit is the server's free disk space, and you are told up front if a file will not fit.

## 2026-11-10 - Sharper point symbols, and image symbols
Point icons now sit centered inside their circle or square background and stay sharp when you change their color. You can also use your own PNG or JPEG images as point symbols.

## [1.3.0] - 2026-11-09

## 2026-11-09 - KML and KMZ keep all their fields
Imported KML and KMZ files now keep every attribute stored on each placemark, not only Name and Description. Numbers and yes/no values keep their types.

## 2026-11-09 - Large imports finish
Big shapefiles and geodatabases no longer stop partway through. Files with date columns import with their dates instead of failing every row.

## 2026-11-09 - Layers with many tables save
A layer with dozens of related tables now saves. Before, a large schema was refused as too big.

## 2026-11-09 - Vector tiles: TileJSON, labels and per-layer settings
Each layer publishes a TileJSON document, carries a label layer, and has its own tile settings for fields, zoom range, cache age and feature cap. Tiles are also cached on disk, so a restart no longer starts cold.

## 2026-11-08 - Address search works on a home NAS; GPS still needs HTTPS
Finding an address works on the plain HTTP address. The browser was asking a path the proxy did not send to the portal. My location is GPS: browsers block it on http://192.168.x.x. The button explains that and points at Tailscale HTTPS. It does not turn GPS on for plain HTTP.

## 2026-11-08 - Tailscale sign-in stays on the name you configure
Signing in from a Tailscale name no longer sends the browser to the LAN address. Set GRATIS_BASE_URL to that name and restart. Keep the volumes. Until you do, the sign-in page shows the line to add instead of leaving the name you opened.

## 2026-11-08 - Shapefile, KMZ, GeoPackage, and GeoJSON load into a data layer
A zipped shapefile, KMZ, GeoPackage, or GeoJSON added to a data layer now keeps its features, not just an empty schema. Dashboards can use that layer after the import finishes. Updating the portal images is enough. You do not reset volumes.

## 2026-11-06 - Pick a location on a map, and sign forms
Location questions in forms now show a small map: tap it or drag the pin to report a spot you are not standing on. Signature questions show a pad to sign with a finger, stylus, or mouse; the signature is saved as an image with the response.

## [1.2.0] - 2026-11-05

## 2026-11-05 - Admin Updates page
Signed-in admins get an Updates page that compares this install with GitHub and lists backup and restart steps. It does not update Docker for you.

## 2026-11-05 - Showcase dashboards on Load sample
Load showcase dashboards adds the public demo's storm-events and West Virginia water-quality dashboards plus Elkins in 3D, each with fresh ids for your install.

## 2026-11-05 - Add layer works on plain HTTP NAS
Opening GratisGIS at `http://` on a LAN address (typical TrueNAS) no longer breaks Add layer, Add group, or drawing. Failed layer creates also show the server reason.

## [1.1.0] - 2026-11-03

## 2026-11-03 - Install on a home NAS
Paste one compose file into TrueNAS or Dockge; the first boot writes secrets and prints the LAN address and admin password. Listens on 8080 by default so your NAS UI can keep 80/443. Optional Tailscale, Cloudflare Tunnel, and public-domain modes are in the TrueNAS guide.

## 2026-11-03 - Live markup with a teammate
When you and a signed-in teammate both edit the same markup set on a map, new pins and sketches show up for each other without overwriting. Anonymous markup still saves the older way.

## 2026-11-03 - @mentions in map comments
On a map, type `@username` in a comment or reply to email that person when they can view the map and your portal has notifications turned on. Unknown names stay as plain text.

## [1.0.0] - 2026-10-31

## 2026-10-31 - Area square next to the scale bar
Maps now show a small square beside the distance scale bar — typically 1 acre, 10 acres, 100 acres, and so on as you zoom — so you can judge area at a glance, not only length. Click the square to cycle units (acres, hectares, square meters, square kilometers, square miles, square feet); the scale bar stays in the matching metric or imperial family.

## 2026-10-31 - Past runs on Analyze
On a data layer's Analyze tab, **Past runs** lists your derived layers from that layer. Re-run creates a new private copy of the same recipe; Edit & re-run opens the matching guided form when one exists.

## [0.9.126] - 2026-10-30

## 2026-10-30 - Buffer from the map layer menu
On a map, the layer ⋮ menu now includes Buffer, Centroids, and Convex hull for data layers. Each opens the guided Analyze form on that layer in a new tab. You can also share `?tool=buffer#data` (and the other Analyze tool ids) straight into the form.

## [0.9.125] - 2026-10-29

## 2026-10-29 - Measure locks top-down for ground area
Opening Measure jumps the map flat and keeps tilt locked so a sketch that looks like it covers a parcel matches the acreage readout and the scale bar. Ground (slope) area stays the main number when terrain is on; horizontal planimetric acres stay listed underneath.

## [0.9.124] - 2026-10-29

## 2026-10-29 - Measure flattens pitched 3D
Opening Measure eases the map to top-down so a sketch that looks like it covers a parcel matches the acreage readout and the scale bar. Ground (slope) area stays the main number when terrain is on; horizontal planimetric acres stay listed underneath. Public landing, item, and basemap gallery endpoints tighten anonymous rate limits further.

## [0.9.123] - 2026-10-29

## 2026-10-29 - Measure ground area on 3D terrain
With elevation terrain on, Measure → Area shows ground (slope) surface acres as the main number, and still lists horizontal planimetric area underneath (the same basis as parcel acre fields). Pitched 3D makes sketches look larger than their map footprint — flatten the pitch and check the scale bar when comparing.

## [0.9.122] - 2026-10-29

## 2026-10-29 - Measure scale bar, more chrome languages, honest data-layer help
The Measure pane no longer covers the map scale bar, so pitched 3D area sketches have ground truth next to the readout. Folder, item, and print-template chrome join the language catalogs. Data layer help drops the “native Esri feature service” claim. Public catalog, CSW, and zoom-to-filter endpoints tighten anonymous rate limits further.

## [0.9.121] - 2026-10-28

## 2026-10-28 - Measure, print preview, and elevation profile
Maps gain a Measure tool for distances and areas, Print this map shows a layout preview before PDF download (with hover thumbnails), and the elevation Profile works again on Web Mercator DEMs — Profile and View From only appear when the map has terrain. Builder and sharing chrome keep expanding through Spanish, French, German, and Brazilian Portuguese. Public layer and catalogue endpoints tighten anonymous rate limits further.

## 2026-10-28 - Full What's new history
The landing What's new card now links to a scrollable `/whats-new` page that lists every past update, grouped by release when a version banner is present.

## [0.9.120] - 2026-10-28

## 2026-10-28 - Analyze shortcuts, field chrome languages, and tighter public API limits
Analyze can now create private PostGIS layers for Group by, Contour, Random sample, Top N, Fishnet, Nearest neighbor, and more from the layer tab. Field and map editor chrome keep growing into Spanish, French, German, and Brazilian Portuguese. Public list and search endpoints that used to share a loose global budget now rate-limit anonymous scans more tightly.

## 2026-10-28 - Group by for this layer from Analyze
On a data layer's Analyze tab, **Group by for this layer** opens one optional group key (or whole layer), one aggregate (count / sum / avg), and an output name, then creates a private PostGIS derived layer. Geometry is always the union of each group (`ST_Union`). Multi-key and multi-agg stay in Create → Derived layer. Expect a server job, not an instant browser result.

## 2026-10-28 - Contour for this layer from Analyze
On a point data layer's Analyze tab, **Contour for this layer** opens numeric field, auto interval, and optional min/max controls and creates a private PostGIS derived layer of TIN iso-lines (each line carries a `level` property). Not iso-polygons; dense point sets can be slow. Same path as Create → Derived layer → Contour. Expect a server job, not an instant browser result.

## 2026-10-28 - Honest Print template help
Help now has a **Print template** item page, and the Print widget / print-templates section describe the shipped paper layouts (page size, map/legend/scale/north-arrow, parameters, browser print) instead of promising DOCX report merges that are not built.

## 2026-10-28 - Random sample for this layer from Analyze
On a data layer's Analyze tab, **Random sample for this layer** opens percentage-or-count, value, and seed controls (with reshuffle) and creates a private PostGIS derived layer. The sample is deterministic for a given seed — not Postgres `random()`. Same path as Create → Derived layer → Random sample. Expect a short server job, not an instant browser result.

## 2026-10-28 - Honest OSM truncated flag on recipe tools
When a recipe tool’s OSM overlay (or nearest-N / relational) result hits a feature cap, the response now sets truncated honestly instead of always claiming the list is complete. Zoom in or tighten the query if you need a full census of the area.

## 2026-10-28 - Top N for this layer from Analyze
On a data layer's Analyze tab, **Top N for this layer** opens numeric field, N, and highest/lowest controls and creates a private PostGIS derived layer with those rows (NULLs last). Same path as Create → Derived layer → Top N. Expect a short server job, not an instant browser result.

## 2026-10-28 - Fishnet for this layer from Analyze
On a polygon data layer's Analyze tab, **Fishnet for this layer** opens cell size, unit, and polygons vs lines controls and creates a private PostGIS derived layer (`ST_SquareGrid`, clipped to the source). Point/line layers do not show the chip. Very fine grids on large extents may hit a ~1 million cell save-time cap. Same path as Create → Derived layer → Fishnet. Expect a short server job, not an instant browser result.

## 2026-10-28 - Nearest neighbor for this layer from Analyze
On a data layer's Analyze tab, **Nearest neighbor for this layer** creates a private PostGIS derived layer that adds `nearest_distance_m` (meters to the closest other feature in the same layer). Same-layer only; large layers can be slow (O(N²)); a single-row layer yields NULL. Same path as Create → Derived layer → Nearest neighbor. Expect a short server job, not an instant browser result.

## 2026-10-28 - Data collection help for field deployments
Help now has a **Data collection** page: what a field deployment includes (map, editable layers, forms), how QR / link share works, Download for offline and Refresh, sync queue and where to review conflicts, and an honest note that this is not Field Maps or Survey123.

## 2026-10-28 - Field offline and GPS chrome follow your language
On a field deployment, Download for offline / Refresh offline cache, Show my location and GPS status, Save feature / Save changes, Layer visibility, related-record sync hints, and the edits-waiting-to-sync badge follow the portal language (English, Spanish, French, German, Brazilian Portuguese).

## 2026-10-28 - Calculate geometry for this layer from Analyze
On a data layer's Analyze tab, **Calculate geometry for this layer** opens length / perimeter / area, unit, and field-name controls and creates a private PostGIS derived layer with that measure (geography, honest units). This is not Calculate field expressions. Same path as Create → Derived layer → Calculate geometry. Expect a short server job, not an instant browser result.

## 2026-10-28 - Vertices for this layer from Analyze
On a data layer's Analyze tab, **Vertices for this layer** creates a private PostGIS derived layer that explodes each geometry into one point per vertex (`ST_DumpPoints`, with `vertex_index`). Dense shapes can produce many rows; multi-part geometries dump all parts together. Same path as Create → Derived layer → Vertices. Expect a short server job, not an instant browser result.

## 2026-10-28 - Bounding boxes for this layer from Analyze
On a data layer's Analyze tab, **Bounding boxes for this layer** creates a private PostGIS derived layer that replaces each feature with its axis-aligned envelope (attributes kept; not one box for the whole layer). Same path as Create → Derived layer → Bbox. Expect a short server job, not an instant browser result.

## 2026-10-28 - Field collect buttons follow your language
On a field deployment, Add at GPS / Add at center (and Vertex at … for lines and polygons), Remove from device, and the map tool labels follow the portal language (English, Spanish, French, German, Brazilian Portuguese).

## [earlier]

## 2026-10-27 - Honest streaming note on large point clouds
On a point cloud item, clouds over about 20 million points show a short note under the 3D viewer: lower in-view density and delayed rebuilds while you pan (stricter again over 100 million). This is a responsiveness tradeoff, not Potree-style LOD or 3D Tiles yet — see Point cloud help.

## 2026-10-27 - Densify this layer from Analyze
On a data layer's Analyze tab, **Densify this layer** opens a max segment length and unit form and creates a private PostGIS derived layer that adds vertices so no segment exceeds that length (`ST_Segmentize` on geography; min 1 m, soft max 100 km). Same path as Create → Derived layer → Densify. Expect a short server job, not an instant browser result.

## 2026-10-27 - Convex hulls for this layer from Analyze
On a data layer's Analyze tab, **Convex hulls for this layer** creates a private PostGIS derived layer that replaces each feature with its convex hull (attributes kept; not one hull for the whole layer). Same path as Create → Derived layer → Convex hull. Expect a short server job, not an instant browser result.

## 2026-10-27 - Simplify this layer from Analyze
On a data layer's Analyze tab, **Simplify this layer** opens a tolerance and unit form and creates a private PostGIS derived layer that drops vertices within that tolerance (`ST_Simplify`; not topology-preserving). Same path as Create → Derived layer → Simplify. Expect a short server job, not an instant browser result.

## 2026-10-27 - Dissolve this layer from Analyze
On a data layer's Analyze tab, **Dissolve this layer** creates a private PostGIS derived layer that unions every feature into one shape (attributes dropped; same path as Create → Derived layer → Dissolve). For one polygon per attribute value with counts or sums, use Group by with dissolve geometry instead. Expect a short server job, not an instant browser result.

## 2026-10-27 - Centroids for this layer from Analyze
On a data layer's Analyze tab, **Centroids for this layer** creates a private PostGIS derived layer that replaces each feature with its geometric center point (same path as Create → Derived layer → Centroid). Expect a short server job, not an instant browser result.

## 2026-10-27 - Erase this layer from Analyze
On a data layer's Analyze tab, **Erase this layer** creates a private PostGIS derived layer that keeps features outside a mask data layer you pick (same path as Create → Derived layer → Erase). Expect a short server job, not an instant browser result.

## 2026-10-27 - Dismiss a sync conflict after you review it
On a layer's data panel, each sync conflict now offers **Dismiss** next to Re-apply. Clear a card you have already recovered (or decided to drop) without changing the live features; after a successful re-apply you can clear it in one step.

## 2026-10-27 - Copy ArcGIS FeatureServer layers into a data layer
On an ArcGIS service item, **Copy selected layers to data layer** pulls the checked FeatureServer layers into a new portal data layer (WGS84). The live pointer stays; copies stop at 50,000 features. MapServer-only URLs are refused unless a FeatureServer twin exists.

## 2026-10-27 - Import File Geodatabase into an existing layer
On a data layer's Import features control, drop a `.gdb.zip` (or `.gdb`) and the portal stages it with server GDAL the same way the create wizard does. If the archive has more than one layer, pick which source layer to load; a background import job fills the sublayer.

## 2026-10-27 - Re-apply sync conflicts on the Android field app
When an offline edit on Android loses to someone else's change, the rejected queue row now offers **Re-apply** next to Discard. Confirm compares your queued edit to what the server has now; updates overwrite, deletes remove, and a missing feature can be recreated.

## 2026-10-27 - Service connection editors follow your language
When you edit a connected service, ArcGIS service, or OGC (WMS/WFS) service, the Probe, layer selection, and Save chrome now follow the language you pick in the user menu (Spanish, French, German, or Brazilian Portuguese).

## 2026-10-27 - Clip a layer from Analyze without leaving the tab
On a data layer's Analyze tab, **Clip this layer** lets you pick another data layer as the cookie-cutter and creates a derived layer that runs the clip on PostGIS. Same honest server path as Buffer; not an instant in-browser result.

## 2026-10-27 - Open public rasters from QGIS with STAC
In QGIS 3.42 or newer, open Data Source Manager, pick STAC, and connect to your portal's `/api/public/stac` URL to browse published rasters without installing the GratisGIS plugin. Private rasters stay off that public catalog.

## 2026-10-27 - Form response-sharing reminder follows your language
The notice above the form designer that explains how form sharing differs from who can see submitted responses now follows the language you pick in the user menu (Spanish, French, German, or Brazilian Portuguese).

## 2026-10-27 - Faster offline refresh on the Android field app
Taking a collection offline again on Android now downloads only what changed on each layer when a previous download left a sync cursor, instead of pulling the whole layer every time. The first download is unchanged.

## 2026-10-27 - Buffer a layer from Analyze without faking meters
On a data layer's Analyze tab, **Buffer this layer** opens a short distance and unit form and creates a derived layer that runs the buffer on PostGIS. The in-browser SQL builder still refuses meter buffers (no PROJ in that engine), so this is the honest path instead of a degree-unit trap.

## 2026-10-27 - See PostGIS tables before you save a connection
When you connect a live PostgreSQL + PostGIS database, Test connection now lists the geometry tables it found (with SRID and a rough row count) so you can confirm the schema before Save.

## 2026-10-27 - Offline edits check for conflicts before they upload
When the field app syncs edits you made offline, it asks the portal whether an update or delete would still be accepted before it applies the change. If someone else already changed that feature, or the values break the layer's rules, the edit stays on the device with the reason instead of partially uploading.

## 2026-10-27 - Download markup as GeoJSON
Open the Markup panel and click **GeoJSON** on a set to download its sketches as a FeatureCollection. Works for any set you can see — handy for dropping redlines into QGIS or emailing a file without promoting to a data layer.

## 2026-10-27 - Re-apply a sync conflict from the layer panel
When a sync conflict shows on a layer's data panel, editors can re-apply the losing edit after a confirm that compares losing vs current. Updates overwrite the live feature, deletes remove it, and a missing feature is recreated from the losing side.

## 2026-10-27 - Anonymous markup on public maps
Map editors can allow signed-out visitors to add their own markup on a public map (off by default). Guests edit only the sets they created in that browser; promoting a set to a data layer still requires signing in.

## 2026-10-27 - Faster offline refresh in the field
Refreshing a cached field deployment now downloads only what changed on each layer, instead of pulling the whole layer again. The first download is unchanged; later refreshes are quicker on big layers and weaker connections.

## 2026-10-27 - Reorder form questions on a phone
The form designer now has up and down arrows on every question row, so you can reorder on a phone or tablet where drag-and-drop does not work. Desktop still has the grip handle for drag reorder.

## 2026-10-27 - More of the chrome follows your language
Error screens, form submission receipts, and the "3D ground ready" chip on maps now follow the language you pick in the user menu (Spanish, French, German, or Brazilian Portuguese), alongside the chrome that already translated.

## 2026-10-27 - Cite a public item in BibTeX, RIS, or JSON-LD
Open a public item's Metadata tab and download a citation for your bibliography. BibTeX, RIS, and Schema.org JSON-LD are available from the same Cite menu, and the same files are at the public API for scripts and harvesters.

## 2026-10-27 - Markup that draws, prints, and promotes
Shared maps now take lines, polygons, text labels, arrows, and circles in addition to pins. Promote a markup set into a private data layer when the redline is ready to become real GIS data. Visible markup also lands on the printed PDF, so the sheet matches what reviewers saw on screen.

## 2026-10-27 - Comments pinned to a place
Open a comment thread on a selected feature or markup sketch. Open threads show as pins on the map; click one to jump straight into that conversation.

## 2026-10-27 - Summarize elevation inside your zones
On an elevation layer, pick a polygon data layer and run zonal statistics. GratisGIS writes a new layer with mean, min, max, sum, and count for the raster cells inside each zone (when server-heavy analysis is enabled on the portal).

## 2026-10-27 - Catch edits that lost a sync race
When two people change the same feature and one save loses the optimistic check, the losing edit is kept as a sync conflict on the layer. Open the layer's data panel to review those conflicts after a field or QGIS sync instead of wondering what disappeared.

## 2026-10-27 - Find the portal from QGIS MetaSearch
Point MetaSearch at the public OGC Records catalog and searchable catalogue collections show up with a GeoJSON enclosure for Add Data. Public themes also use curated DCAT / Aardvark theme values so harvest tools get a clean theme facet alongside free-form keywords.

## 2026-10-27 - Demo database stays on the proven Postgres line
A release that tried to jump the demo host to Postgres 18 without migrating the existing data volume was rolled back. The portal keeps running on Postgres 17 until a planned dump-and-restore upgrade is ready.

## 2026-10-27 - Smarter CSV uploads, and a quieter point-cloud pan
Upload a spreadsheet and the portal looks for coordinate columns, US place names, and addresses it can geocode on your own Nominatim. Huge point clouds keep streaming while you pan, and only redraw when the camera settles, so a 200-million-point cloud no longer freezes the map mid-drag. Much of the portal chrome is also ready for Spanish, French, German, and Brazilian Portuguese when you switch locale.

## 2026-10-03 - Sign-in settings load again
Organization admins can open Sign-in and see work-account methods and the authenticator switch. A map that uses a built-in basemap such as Positron no longer stops the Housekeeping page from loading.

## 2026-10-03 - Phone layouts, and building from a description
Dashboards, maps, and the item filter now fit a phone: indicators sit two across, maps and charts stack, and the filter opens as a sheet instead of running off the screen. You can also describe a layer, map, form, or app, by typing or by voice, and the portal builds it from layers you can already read. Ask a question about a layer you can open, download a PDF receipt of a form response, and import a spreadsheet that only has an address column.

## 2026-10-03 - A quieter frame, and an optional writing assistant
The portal chrome is now a cool chart sheet, so the map stays the loudest thing on the page. Organization admins can also turn on a writing assistant (ChatGPT, Claude, Grok, or a model you host) that drafts item text from the title, description, and field names. It stays off until an admin saves a key, and the key never comes back to the browser.

## 2026-09-08 - The field app works where the signal does not
Take a photo with no connection, and take it while you are still filling in the record: it stays on the device with the record and uploads once the record itself has landed, and nothing is reported as sent while its photo is still on the phone. Edits the server refuses, because a value breaks the layer's rules or you have lost access to the layer, no longer retry forever or vanish. A red "edits need attention" chip lists them with the reason; fix the value and retry, or discard the edit. Correcting a record you added offline no longer loses the original. And if your data lives in a spreadsheet, the New Data Layer wizard now takes a CSV and finds the coordinate columns itself, whether they are called latitude and longitude, LAT and LNG, or x and y.

## 2026-09-03 - Edit a layer straight from the map
Open a map you can edit and an Edit toolbar appears next to the selection tools, on any layer you have permission to change. Click a feature to drag its vertices, draw a new one and fill in its attributes, or delete one, all without building an editing app first. The attribute table edits inline too, and a Calculate Field option fills a column from an expression. Every save is checked against the layer's rules, so a value the layer would not accept is refused with a plain-English reason. Field edits the server refuses now wait for you with that reason instead of retrying forever.

## 2026-08-19 - Dashboards, without a separate dashboard app
You can now build a dashboard: big-number indicators, charts, tables,
and maps, refreshing on their own once a minute. Start from the KPI
Dashboard or Operations Board layout when you create a web app. The
part worth knowing: these are the same widgets as everything else, so
a dashboard can grow a map, an editing tool, or another page later,
and an indicator can sit in the corner of a map app. There is no
separate dashboard product to get stuck inside. Charts also got a
proper settings panel and now do their counting on the server, so
they stay quick on big layers and show totals for whatever each
viewer is allowed to see.

## 2026-08-19 - Browse your rasters from QGIS, no plugin needed
Newer QGIS (3.42 and up) has a built-in catalog browser, and this
portal now speaks its language. Point it at the portal and your
imagery, elevation, and other raster layers appear with their
footprints on the map, filterable by area and date, ready to load.
Public layers work without signing in; an API key shows everything
you can see, with the usual sharing rules applied.

## 2026-08-18 - Search can find your rasters now
Imagery, terrain, and lidar layers never recorded where on the map
they are, so searching by area quietly skipped them, and zooming to
one from desktop GIS software went to the whole world. Every raster
and point cloud now records its map extent, including ones uploaded
long ago, so area search matches them and zoom-to lands on the data.

## 2026-08-17 - The QGIS plugin reaches 1.0
The official GratisGIS plugin for QGIS is at 1.0, with every flow
tested by hand on a real install, and it is now in the official QGIS
plugin repository: open Plugins, search for GratisGIS, and install.
From inside QGIS you can search the portal, inspect items, publish
vector and raster layers, publish an open project as a portal map,
clone a layer to take into the field, and sync your edits back.
Private layers work throughout: create a read-only API key under
Profile and QGIS sees exactly what you see.

## 2026-08-17 - Private layers open in any desktop GIS
A new signed-in data feed serves every layer you can see, not just
public ones, in the standard format desktop GIS software reads. That
means private and organization layers open as real feature layers
with working attribute tables, using the same API key that already
draws them. Sharing limits still apply to every read. Layers also
report how many features they hold, so client software can pick real
features for small layers and fast tiles for county-scale ones.

## 2026-08-15 - Raster layers draw in desktop GIS too
Layers stored as tile packages or single image files could only be
viewed in the portal itself. The portal now serves plain map tiles
for all of them, so QGIS and similar tools draw them like any other
tile service, with no special support needed. Private layers still
require sign-in. Elevation layers draw as a picture of the terrain;
download the file itself if you need the elevation values.

## 2026-08-10 - Backups you can actually trust
For self-hosted portals: backups now stream straight into the archive
instead of needing twice their own size in free disk, old archives
are cleaned up before every run rather than only after a successful
one, and a backup that cannot fit refuses to start and says how much
space it needs. A running backup can be cancelled. And a new health
check reports the age of the newest archive actually on disk, so a
backup that has been failing quietly shows up immediately instead of
looking fine for weeks.

## 2026-08-08 - Run Python and notebooks on a schedule
The portal can now run your Python for you, on its own, hourly or
daily or monthly. Paste a script or upload a Jupyter notebook, give it
a schedule, and a layer that should be refreshed every month actually
is. Notebooks keep their charts and their explanations alongside the
results, so a job somebody else set up is readable rather than a wall
of print statements. Your administrator has to turn this on.

## 2026-08-08 - A much bigger Python toolkit
The `gratisgis` Python package went from reading and writing features
to most of what you can do in the browser: load a shapefile or
GeoPackage into a layer, export to GeoParquet or CSV, attach and
download photos, create and share layers, compute a field across a
whole layer at once, and run buffers and other geoprocessing on the
server so the data never has to come down to your machine. There is
now proper documentation with worked examples under Help.

## 2026-08-05 - Reading a big layer from a script
Pulling a large layer into a script used to fetch the whole thing at
once, and past a certain size it quietly stopped short, so you could
end up working with only part of your data without being told. Reads
now come back a page at a time, and the Python package handles the
paging for you. Editing the layer while a script reads it no longer
risks skipping or repeating a feature.

## 2026-08-05 - Use your portal from Python
You can now reach the portal from outside a browser. Create an API key
under Profile, then read and write your layers from a notebook, a
script, or a scheduled job on your own machine. A key acts as you, so
it sees exactly what you see, and you can make it read-only in one
click. There is a small Python package to go with it, so pulling a
layer into your own analysis is a couple of lines.

## 2026-08-03 - Terrain at full detail, however big the area
Elevation, hillshade, and height maps used to cap out on large
areas, forcing a coarser resolution. The portal now builds them in
pieces behind the scenes and joins them seamlessly, so a whole
county renders at full detail. And 3D is now a proper on/off
switch: flip to a flat view to check something, flip back, and
your elevation setup is exactly as you left it.

## 2026-08-03 - Many images in, one imagery layer out
Aerial imagery usually arrives as a pile of tiles. Pick them all
in one upload and GratisGIS stitches them into a single seamless
layer, with a time estimate up front and the ability to add more
images later without re-uploading what's already there. Where
images overlap, the newest one wins.

## 2026-08-02 - One map, many elevation surfaces
3D terrain used to mean picking exactly one elevation layer, so a
map spanning two lidar surveys could only extrude one of them.
Terrain is now a stack: add every elevation layer the map needs,
move the best one to the top, and the ground composes itself, even
for areas covered by different surveys. Layers made from a survey also
remember their elevation layer and offer to bring it along when
they join a map.

## 2026-08-02 - Big lidar uploads got dependable
Uploading hundreds of lidar tiles no longer rides on every single
round-trip succeeding: tiles go up a few at a time, transient
failures retry themselves, and if a tile still fails you can retry
just that one or start the merge with what made it. Merges also
tell you up front roughly how long they'll take, and a batch too
big to finish is refused immediately with advice, not hours later
at a timeout.

## 2026-07-26 - The portal tells you what build it's running
The version now shows in the landing page footer and at the bottom
of the user menu, linking to that release's notes. Handy when
reporting a bug: quote the version and we know exactly what you
were looking at.

## 2026-07-23 - Combine lidar tiles into one point cloud
Lidar usually arrives as a grid of tiles. Upload several .laz files
together and GratisGIS merges them into a single seamless point
cloud, with progress as it works. Got more tiles later? Add them to
the existing point cloud from its page and it re-merges, so county
scale coverage can grow as you collect it.

## 2026-07-21 - How tall is everything?
Point clouds can now produce a height-above-ground map: the height
of trees, buildings, and anything else standing on the bare earth,
colored from transparent (open ground) to deep green (tall). One
click on the point cloud's page, and the result is a normal layer
for any map.

## 2026-07-21 - Measure the ground: elevation profiles
Every map now has an elevation profile tool in the toolbar. Draw a
line across the landscape and get an instant chart of the ground
height along it, with the distance, the low and high points, and
the total climb, in feet or meters. Hover the chart and a marker
follows along the line on the map. It works in web apps too: app
builders can drop an Elevation Profile button next to any map.

## 2026-07-21 - See what's visible from a spot
Pick a spot on a map, set a height and how far to look, and
GratisGIS works out exactly which ground can be seen from there,
using your lidar-derived terrain. The answer appears right on the
open map as a green overlay, and it's saved as a normal layer you
can style, share, and reuse. Handy for siting towers and cameras,
checking view protection, or planning an event.

## 2026-07-21 - Contour lines and steepness maps
Elevation layers can now produce two classic map layers on their
own page: contour lines drawn at whatever spacing you choose (with
elevations in both feet and meters, ready for labeling and popups)
and a steepness map that colors the ground from green (flat) to red
(very steep). Both land as regular items you can add to maps,
style, and share like anything else.

## 2026-07-21 - Make the hills stand out
3D maps have a new "height boost" slider under the basemap button.
True scale is honest but gentle terrain can be hard to read; a
little boost makes the shape of the land pop for presentations and
review meetings.

## 2026-07-20 - Just open a map
You no longer need to create a map item before you can look at
something. "Open a map" on the content page starts a blank working
map, and every layer, imagery, and lidar item now has an "Add to
map" button that drops it onto a new working map or any map you
already have. Like what you see? Save it with a name and it becomes
a regular map. Close it without saving and nothing is left behind.

## 2026-07-20 - See your maps in 3D
Maps can now show real terrain. Create an elevation layer from any
lidar point cloud with one click, pick it under the map's basemap
button, and the whole map lifts into 3D: the basemap, imagery,
boundary lines, and labels all follow the actual hills and valleys.
Hold right-click and drag to tilt and look across the landscape.

## 2026-07-20 - Turn lidar into hillshade and elevation layers
Point cloud pages now have an analysis section that runs on your
server in the background. Build a shaded-relief picture of the bare
ground (even under tree cover) or save the ground surface itself as
an elevation layer, watch the progress as it works, and get a
finished layer you can share and drop into any map. The results
also download as standard GeoTIFF files for QGIS and other desktop
GIS software.

## 2026-07-20 - Lidar point clouds inside your maps
Point clouds are no longer viewer-only. Add one to any map like any
other layer, style it per layer (color by elevation or intensity,
pick a color ramp, point size, and see-through level), and combine
it with parcels, imagery, and everything else. Large clouds stream
in as you pan, with a status message while they load.

## 2026-07-20 - Imagery layers in maps
Uploaded imagery and analysis results now go straight into maps as
layers, not just as basemaps. Pick them from the Add layer list,
stack them with your other layers, and fade them with the opacity
slider to compare against what's underneath.

## 2026-07-19 - Build analysis queries without writing SQL
The Analyze workbench now opens with a guided builder: pick fields,
add filters with plain-language operators, group and aggregate,
sort, and apply spatial options like centroids, convex hulls, and
real-meter area or length columns. The SQL it generates stays
visible below and one click away from editing, so you can learn the
language as you go or drop into raw SQL whenever you want.

## 2026-07-19 - Spatial SQL in the browser
The Analyze workbench now loads the DuckDB spatial extension, served
from your own portal. Buffers, intersections, areas, distances, and
spatial joins all run as SQL right in your browser, and saved
results keep real geometry. A new Geometry summary starter shows
each layer's geometry types and extent in one click. Nothing is
sent to the server and nothing is fetched from third-party services.

## 2026-07-17 - Analyze layers with SQL, right in your browser
Every data layer now has an Analyze button that opens a SQL
workbench powered by an in-browser database engine. Preview rows,
profile every column in one click, group and count, or write any
query you like. Queries run entirely on your machine: nothing is
sent to the server, results appear in milliseconds, and it works on
layers of any size your browser can hold. Any result can be saved
as a new private layer with one click, ready to share, map, and
export like anything else in your portal. Spatial functions are
coming next.

## 2026-07-17 - Download permission now covers every export
Layer exports (CSV and GeoParquet) now respect the download
permission consistently: if a layer is shared with you as view
only, the export options are hidden and the server declines bulk
downloads. Viewing maps and browsing attributes work exactly as
before. Owners, org members on org-shared items, and shares that
include download are unaffected.

## 2026-07-17 - GeoParquet import and export
Data layers now speak GeoParquet in both directions. Drop a
.parquet or .geoparquet file into the import wizard to load it as a
layer, and export any portal-hosted layer back out as GeoParquet
from the layer page's Export menu. Exports cover every feature in
the layer (no table cap), keep typed columns and geometry, and open
directly in QGIS, DuckDB, pandas, and other modern data tools.
Exporting requires download permission on layers shared with you.

## 2026-07-17 - A guided sample workspace
New portals no longer start empty. An admin or contributor with a
fresh workspace gets a welcome panel with three starting points,
including one-click sample data: a complete Randolph County, West
Virginia workspace with styled map layers, a derived analysis
layer, an issue-report form with mapped responses, a field survey,
public viewer and explorer apps, and a search tool. The public demo
at gratisgis.org now runs this same workspace, so what you explore
there is exactly what you get at home.

## 2026-07-16 - Dark mode
The portal now follows your system's light or dark preference, and
an appearance picker in the user menu (next to the language picker)
lets you pin light, dark, or system. Every surface, from the items
list to the map editor chrome to toasts and dialogs, renders in
both themes.

## 2026-07-16 - A new look
GratisGIS has a real identity now: the Contour mark (a "G" drawn as
nested elevation contours), a warm paper-and-sage palette across
the whole portal, a matching sign-in page, and a refreshed type
scale that makes small labels easier to read. Dialogs gained
consistent keyboard and focus behavior, and quick actions now
confirm with unobtrusive toast notices instead of blocking popups.

## 2026-07-15 - More of the portal in your language
The items area and every sharing surface (share dialogs, access
tiers, expiry, the trash) now translate into Spanish, Portuguese,
French, and German, roughly 270 new strings per language on top of
the app chrome that already translated. The seed is still machine
translated and tagged "(MT)" in the language picker; native-speaker
fixes are welcome.

## 2026-06-19 - Search finds features by their attributes
The search bar on maps and apps now searches the features inside
portal-hosted data layers, not just layer names. Type an owner,
road name, or facility and matching features appear with a
fly-to-and-highlight on pick. Works for signed-in users and on
public maps for anonymous visitors, wherever a layer's fields are
marked searchable.

## 2026-06-01 - Spanish, Portuguese, French, German seed translations
The four non-English catalogs are now seeded across every
already-wired UI key, so the menu items, dialogs, and other
strings the portal currently translates render in your chosen
language. The seed is a machine-translated pass and the locale
picker tags it "(MT)" so you know to expect rough edges; native
speakers, please open a pull request fixing anything that
sounds wrong (the picker now links to the contributor guide).

## 2026-06-01 - Pick your portal language
A language picker now lives in the user menu in the top-right.
Five languages are available: English, Spanish, Portuguese
(Brazil), French, and German. Your pick is remembered across
sessions. The translation coverage is still small (the picker
shows each language's completeness), so most of the UI still
renders in English for now; the navigation menu and Print this
map dialog are translated as a start, and contributions extend
the rest as the catalogs fill in.

## 2026-06-01 - Live PostgreSQL: any projection, no raw SQL filtering
Two upgrades to live PostgreSQL + PostGIS layers. First, tables in
any spatial reference system PostGIS knows about now render
without needing to be in WGS84: the portal reprojects on the
server with the GiST index still in play. Second, the layer
filter you already use on any other map layer (column / operator
/ value rows) is now translated to safe parameterized SQL on the
PostgreSQL side, so the database only sends back the rows that
match. The raw SQL escape hatch is still there for power users.

## 2026-06-01 - Clip and erase by another layer
Two new analysis steps. Clip cookie-cutters your features by
another layer so only the parts inside survive (handy for "this
dataset, but only inside this district"). Erase is the inverse,
so you get only the parts outside (handy for "everything except
this exclusion zone"). Attributes pass through unchanged on
both. Add either from the toolbox in the derived-layer
builder under "Compare with another layer."

## 2026-06-01 - Print PDFs match the map you're looking at
The printed PDF now paints layers with the same colors and labels
as the on-screen map: unique-value renderers, class-breaks, time-
bins, and text labels all carry through, not just the simple
fill / outline colors. The bound map's own basemap renders in the
PDF too (raster, PMTiles, and Cloud-Optimized GeoTIFF), instead
of vanilla OpenStreetMap. When the print Map element has a fixed
scale set, the PDF honors that scale.

## 2026-05-31 - Print scalebar + north arrow read the actual map
The scalebar on a print layout now computes its bar length from
the bound map's center latitude and zoom and labels itself with
a real distance (m / km / ft / mi) rather than a placeholder.
The north arrow rotates to keep north up regardless of how the
map is oriented. ArcGIS REST and live PostGIS data layers now
paint into the print PDF too, alongside data-layer sources.

## 2026-05-31 - Sharper print maps + real layer-bound legend
The print pipeline now renders maps inline rather than via an
embedded frame, so vector layer data paints as path primitives
in the PDF instead of an embedded raster. Layer-bound legend
elements show the bound map's actual visible layers, with a
swatch per layer that matches the layer's style. Private maps
and private templates render too (previously the preview only
worked for publicly-shared items).

## 2026-05-31 - Print PDFs render the real layout
The server-side print path now reads the print template's actual
layout: title text and parameter bindings, image elements, lines
and rectangles, scalebars and north arrows all render at the
right paper size, with the right fonts and colors, in the right
positions. Map frames embed the calling map; the layer-bound
legend lands next.

## 2026-05-31 - Better-quality print PDFs
The print pipeline now has a server-side render path. Instead of
relying on the browser's print dialog, the portal renders the
layout in a headless browser running on the server and returns a
vector-fidelity PDF. Text stays selectable, lines stay vector,
multi-page layouts come out clean. Phase 2.1 finishes wiring the
existing print designer's layout elements into the new pipeline.

## 2026-05-31 - Multi-language foundation in place
The plumbing for translating the portal into other languages
just landed. Five locales are on the supported list (English,
Spanish, Portuguese for Brazil, French, German); for now the
non-English catalogs are empty and fall back to English, but
the runtime, the Accept-Language negotiator, and the
contributor guide are ready. Help us translate at
CONTRIBUTING-TRANSLATIONS.md.

## 2026-05-31 - Point a map at a live PostgreSQL + PostGIS database
A new connection type lets you register a live PostGIS database
and render its tables on maps without copying the rows in. Every
viewport move issues a bounding-box SELECT directly against your
database; the GiST index does the spatial work. The password is
stored encrypted and never reaches the browser. Bring your own
warehouse, no data migration needed.

## 2026-05-31 - Print this map, one click away
A Print button in the map editor opens a chooser: create a new
print layout pre-bound to this map, or pick an existing layout
to print with. The Map, Legend, Scalebar, and North arrow auto-
bind to the calling map so you skip the manual wiring. Higher-
fidelity PDF rendering lands next.

## 2026-05-31 - Workflows: analysis as a connected graph
The analysis engine now understands a workflow as a graph of
connected steps, not just a straight line. One result can flow
into multiple downstream steps, and multiple results can
converge. Existing tools keep running unchanged; new node
kinds and the visual graph editor land in the next phase.

## 2026-05-30 - Plug your portal into AI assistants
A small MCP server ships with the project so MCP-compatible
desktop AI tools can read your items and layer features
directly. List items, fetch metadata, read features as
GeoJSON, all gated by your normal portal permissions.

## 2026-05-30 - Smart CSV uploads
Drop a CSV with latitude and longitude columns and get a
mapped layer in one step. Sloppy column names like "LAT" or
"x_coord" are auto-detected. Tab and semicolon delimiters,
UTF-8 BOM, and European decimal commas all just work.

## 2026-05-30 - See who else is on the map
Avatar chips at the top of the map canvas show every viewer
who currently has the map open. Each person's cursor renders
as a colored arrow with their name so a teammate over a video
call can point at something without giving you coordinates.

## 2026-05-30 - Conversations on a map
Threaded comments scoped to a map. Open a thread, reply,
resolve when answered. Anyone who can view the map can join
the conversation. Comment authors can edit their own posts
for 15 minutes; map editors can clean up at any time.

## 2026-05-30 - Map markup and redlining
Anyone who can view a shared map can drop colored pins on it
to flag issues, without needing edit permission. Each
reviewer's markup gets its own distinct color so multiple
people's notes don't blur together. The classic "manager
opens the map, flags three parcels, ships the URL back to
the team" workflow.

## 2026-05-24 - Query OpenStreetMap from your tools
Build tools that ask OpenStreetMap for things in the real world.
Pick "Gas stations" or "Restaurants" (or any of ~1,600 other
categories), draw an area on the map, optionally add a filter
like "brand = Citgo", and matching features show up on top of
your map with proper attribution. No coding required.

## 2026-05-24 - Custom tools for web apps
Build your own buttons inside a web app that run on-demand actions on
the map. A "Select By Location" starter is ready to drop in: click it,
draw an area, pick a relationship, and the matching features light up.

## 2026-05-24 - Better map symbols
Choose from 150+ professional point symbols (or upload your own SVG).
Line and outline styles now support dashes, dots, and rounded corners
to match the look of paid GIS tools.

## 2026-05-22 - Smoother imports from ArcGIS Online
Pull layers, maps, and files over from AGO with live progress
feedback and a cancel button. Large org migrations no longer time
out silently.

## 2026-05-13 - Designer-driven thumbnails
Item thumbnails are built from a small visual designer you can
re-open and tweak any time. Renaming or changing colors regenerates
the thumbnail automatically.

## 2026-05-08 - Save and load Web Map JSON
Export a map's full setup (layers, styling, viewport) as a standard
JSON file. Import the same file later or share it with someone else
to reproduce the map exactly.
