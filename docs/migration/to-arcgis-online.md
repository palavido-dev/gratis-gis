# Sending an organization to ArcGIS Online or Enterprise

The reverse of [from-arcgis-online.md](./from-arcgis-online.md): copy a
GratisGIS organization's content into an ArcGIS Online or ArcGIS
Enterprise organization, so leaving is always possible.

> **Status:** #870. Feature layers (schema, pick lists, data,
> attachments), uploaded files, maps, groups and sharing are sent.
> People are not. The page is Admin, Migrations, To ArcGIS Online
> (the API is `/api/admin/export-ago`). This was built and tested against a model of the ArcGIS REST
> API, then run once against a live ArcGIS Online organization; see
> "First live run" below for what that run found.

## What is sent, what is not

| Here | In ArcGIS | Notes |
| --- | --- | --- |
| Data layer item | One hosted feature service, one layer or table per layer | Fields, yes/no (as a 0/1 field with a Yes/No pick list), dates, pick lists (including a shared pick list item, sent as a pick list on the field) and number ranges carry over. Anyone who can see the ArcGIS layer can see every label in its pick lists, so check a shared list before you send a layer that uses it. Each feature also gets a `gratis_id` field holding its stable id. |
| Feature attachments | Attachments on the same feature | Up to 25 MB each. |
| Uploaded file item | One file item | Up to 50 MB, and only types ArcGIS has an item type for (PDF, images, CSV, Office files, KML, GeoJSON, text). |
| Map item | One web map | Its layers point at the feature services sent, bottom layer first. Carried over: basemap, starting view, layer visibility and opacity, zoom limits, simple filters, a simple, unique-value or class-break colour scheme, and which fields the popup shows. Layers from ArcGIS services stay as they are. Labels, icons, expression fields, time and boundary filters, zoom-dependent symbols, drawings and 3D terrain are not carried over, and each is named in the report. A layer whose data was not sent is left out and named. A map with no sendable layers is not made. |
| Group | One private or organization group | Only the signed-in ArcGIS user is a member. A group that is public here becomes an organization group. |
| Sharing | Shared with the ArcGIS organization and with groups | Items that are organization or public here are shared with the organization. Items shared with a group here are shared with that group, if the group was sent. Nothing is ever made public in ArcGIS. |
| People | Not sent | Items go to the signed-in ArcGIS user. Group members are not added. |
| Tile layers, point clouds, apps, forms | Not sent | Listed in the dry run. |

A map's filter is sent as an ArcGIS definition expression. "Is not" keeps
features with no value, as here, and "contains" ignores case. A filter
that cannot be said the same way (a number comparison on a text field, a
field that was not sent) is left off, which makes the layer show more in
ArcGIS than here; the report says so for each. A credential in a basemap
or service address (a token, key or password) is taken out and named; a
basemap that uses this install's own key is left out. Sharing that was
removed here is removed again in ArcGIS for groups. Sharing with the
organization cannot be taken back through the ArcGIS API as far as we
know, so the run lists such items every time until they are made private
in ArcGIS.

Maps are built after the layers, because a web map points at the layers
that were sent. A map that depends on a layer you did not send is made
without that layer. A changed map is left alone unless you choose
"replace", which rewrites that web map in place. Sharing is applied again
on every run and never removes an existing share.

Everything that does not map cleanly is listed in the dry-run report or
the run result. Nothing is dropped quietly.

## Setting up

1. In ArcGIS, register an application (Content, New item, Application)
   and add this portal's callback address, for example
   `https://portal.example.org/admin/migrations/to-ago/callback`, as a
   redirect URI. The export uses the authorization code flow with PKCE,
   so no client secret is needed. The same client id can be used as the
   import connection (Admin, Migrations, From ArcGIS Online).
2. The ArcGIS user who signs in needs the privileges to create content
   and publish hosted feature layers (`portal:user:createItem`,
   `portal:publisher:publishFeatures`). The dry run checks this and says so.
3. Everything is created as that user, in the root folder.

## What the admin agrees to

Signing in gives the portal the use of the whole ArcGIS account for up
to two hours: ArcGIS sign-ins have no narrower scope. The portal uses it
only to create the items the dry run lists, and deletes it when the
export ends. An organization export includes every member's items,
private ones too, and everything is created under the ArcGIS account
that signs in. The consent (with a version number) is recorded on the
job. Only the admin who signed in can plan or run that export; any admin
can look at it or cancel it. An organization has one export planning or
running at a time.

An ArcGIS Enterprise portal on a private network cannot be reached: the
outbound guard refuses private addresses, and there is no operator
allowlist yet.

## Flow

1. `POST /api/admin/export-ago/oauth/start` with the connection id, the
   callback address, the categories to send (`feature_layers`, `files`)
   and `acknowledge: true`. This is the export's own consent. The answer
   is the ArcGIS sign-in address.
2. After signing in, the callback page posts the `code` and `state` to
   `POST /api/admin/export-ago/oauth/callback`. The server trades the
   code for a token and keeps it, encrypted, on the export job. The
   token is never sent to the browser.
3. `POST /api/admin/export-ago/jobs/:id/plan` runs the dry run. Poll
   `GET /api/admin/export-ago/jobs/:id` until it is `planned` and read
   `plan`.
4. `POST /api/admin/export-ago/jobs/:id/run` sends what the dry run
   showed. A different selection needs a new dry run.
5. The token is deleted when the job ends, is cancelled, or runs out
   (the sign-in asks for two hours).

## Running it again

What was sent is remembered by target organization and our item id.
A second run sends nothing that is already there and unchanged. Changed
layers are left alone unless `onChanged` is `replace`, which empties and
refills the same ArcGIS layer (so maps built on it keep working). If the
layer's fields changed, it is not replaced; delete the copy in ArcGIS
and run again. If the copy was deleted in ArcGIS, it is created again.
A run that stopped partway is rebuilt from scratch.

If the sign-in expires partway, sign in again and run again: what was
already sent is not sent twice.

## Throttling

HTTP 429 and 503 replies, and ArcGIS error 429, are waited out with
exponential backoff (honoring `Retry-After`, never more than 60 seconds
at a time, six waits at most per call). A call that may have half
succeeded, such as adding features, is never repeated after a dropped
connection, so no feature is sent twice.

## Security

- Every call goes through the outbound guard (no private addresses). Redirects are never followed, so the token cannot be carried to another host.
- The token travels in the request body, never in a URL, and only to the
  portal and the servers it lists as its own (plus `*.arcgis.com` for
  ArcGIS Online). A service address on any other host is refused.
- Org admins only, signed in to the portal (not an API key).
- Consent and each run are written to the admin audit log.

## First live run

Run on 23 December 2026 against an ArcGIS Online organization, from a
portal on release 2.6.0 plus the fix for the first finding below. One
layer item (two layers: 34 trees with points and 44 inspection rows) with
9 and 10 photo attachments, and the map that draws it. Layers and the web
map were sent; groups, sharing and uploaded files were not part of this
run.

| Check | Result |
| --- | --- |
| Sign-in (authorization code with PKCE, redirect address registered on a developer credentials item) | Worked. |
| Dry run | Worked, after fix 1. It listed 1 layer item, 78 features, 19 attachments, 1 web map. |
| Run | Succeeded in 25 seconds, nothing failed or was skipped, no throttling. |
| Hosted feature service | Created. The layer has 34 features and the table 44, as sent. |
| Field types | Right: text, integer, double, date, object id, global id, and the `gratis_id` field. A field with several choices arrives as one comma separated text, as the dry run said. |
| Attachments | All 19 accepted by ArcGIS. |
| Pick lists | **Lost** on the first run (finding 2). The fix is not yet confirmed live. |
| Web map | Created, but opened as a blank map with no basemap (finding 3). The fix is not yet confirmed live. |

Findings and what was done about each:

1. **Wrong privilege name.** The dry run asked for `portal:user:publishFeatures`, which does not exist, and so blocked every account. The name is `portal:publisher:publishFeatures`. Fixed.
2. **Pick lists did not arrive.** The layer reader shared with the organization export dropped each field's pick list or range before the export saw it, so none was sent (the yes/no lists, which are built on the way, did arrive). The reader now keeps them, and a field that uses a shared pick list item gets that list's entries as its pick list (a list that is missing or empty is named in the dry run and not sent). A field that holds several choices as one text is sent without a list, and the dry run says so. Not yet confirmed live.
3. **Blank web map.** A web map with an empty list of base layers draws nothing, so when the map has no basemap of its own the web map now names ArcGIS's topographic basemap. That alone was not enough: the map still opened blank. Test web maps in the same account showed the cause was the starting view, written as a point and a scale. Map Viewer shows nothing for that. It now writes the starting view as an extent, as Map Viewer itself saves it, and a test web map written that way drew the layer with its colours.

### Third run, with fixes 2 and 3

Same layer item and map, sent from the demo portal after the fixes were merged. It succeeded: 78 features and 19 attachments, nothing failed or skipped.

| Check | Result |
| --- | --- |
| Web map | Fixed. It opens in Map Viewer with the Topographic basemap, the trees drawn in colour by condition, and the start view on the town. |
| Pick lists | Fixed. Species (a shared pick list item, 14 entries), condition, planting site, action needed and the yes/no field arrive as lists. A number range (trunk diameter) arrives as a range. Fields that had no pick list stay plain text. |
| Multiple choice field | Sent as one text of 4000 characters, with no list. Its choices in a plain text field description did **not** show in the Data tab, which reads "A brief description of the item is not available". The description is now written in the JSON text format Map Viewer keeps; confirmed in the fourth run. |

### Fourth run, with the final fixes

A made-up test layer with four points, a pick list item of 5,001 entries used by one text field, one stored value that is not in the list, one empty value, and two multiple choice fields (one with the labels "<5 cm", ">=30 cm" and "≤ 2 m", one with 300 choices). It succeeded: 4 features, nothing failed.

| Check | Result |
| --- | --- |
| Pick list of 5,001 entries | Accepted. The field shows as "List (5001)" and the table shows the labels. The dry run says that ArcGIS may refuse or slow down with a list that long. |
| Value that is not in its list | Sent as it is and kept. The table shows the raw value, and ArcGIS raised no error. The dry run counts such values and says so. |
| Multiple choice field | Arrives as one text with no list. Its choices show in the field description in the Data tab, with the value type "Type or Category", once the description is written as JSON (a value and a value type). |
| Angle brackets in a description | Replaced by single angle quotation marks (‹ ›), so "<5 cm" keeps its meaning. The signs for less or equal and greater or equal pass through. |
| Long choice list | The description is cut at the end of an entry and ends with "and more", within the length limit. |

Anyone who can see the ArcGIS layer can see every label in its pick lists. Still to check live: the popup fields, a long text value over 4000 characters, and a layer with a very large number of features.

Not yet run live: uploaded files, groups, sharing, a second run that sends nothing, a deleted service created again, and markup in a text value. The steps for those are the list below, which remains the plan for the next live run.

Steps for a live run, with a test ArcGIS Online organization (a free trial is enough) and a portal
that has one small data layer with a few features and an attachment,
and one PDF:

1. Register the application and callback as above.
2. Sign in, run the dry run, read the report.
3. Run it. Check in ArcGIS: the feature service exists, has the right
   field types, the pick lists, the right feature and attachment counts,
   and the PDF opens.
4. Run again: the run result should say everything was already sent.
5. Delete the feature service in ArcGIS, run again: it should be
   created again.

6. Put a text value with markup (for example `<b>x</b>`) in a field and
   send it: ArcGIS removes unsafe markup, so check what arrives.

For maps, groups and sharing, also check in ArcGIS: the web map opens, its layers
draw in the same order as here, the filter, colours and popup fields are
right, the starting view is right, the group exists, and each item is
shared as the report says (and none is public). Then check what we could
not confirm: make an item private here that was shared with the
organization, run again, and see whether it stops being shared with the
organization in ArcGIS. The run sends `org=false` only when the item is
shared with groups too; if the organization share stays, tell us and the
run will send it. Also take an item out of a group here and check it
leaves that group in ArcGIS.

