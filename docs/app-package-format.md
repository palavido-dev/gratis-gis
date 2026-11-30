# App file format (export and import of custom apps)

Issue #856. One JSON file moves a custom app (`web_app` with the custom
template) or an app template (`app_template`) between installs.

Code: `apps/portal-api/src/app-package/`, types in
`packages/shared-types/src/app-package.ts`. Help page:
`apps/portal-web/content/help/web-apps/move-an-app.md`.

## Routes

| Route | Needs | Does |
| --- | --- | --- |
| `GET /api/items/:id/app-package` | read the item | Download the file. `?images=0` leaves images out. |
| `POST /api/items/app-package/preview` | contributor role | Read a file, list its dependencies with candidate matches on this install. Writes nothing. |
| `POST /api/items/app-package/check` | contributor role | Check one dependency's fields against an item. Writes nothing. |
| `POST /api/items/app-package/import` | contributor role | Create a new app or template. Never overwrites. |

The file travels in the request body as JSON, so it is bound by the 10 MB
JSON body limit. Images are carried inside the file as base64, at most 2
MB each and 6 MB in all, which keeps the file inside that limit. A file
is never written to disk. One JSON file is used rather than a zip, so an upload
needs no zip parsing of untrusted input.

## Layout

```
format          "gratisgis-app"
formatVersion   1                  version of this layout
exportedAt      ISO time
kind            "app" | "template"
title, description?, tags?
app             the CustomAppData as saved (its own `version`, 1 to 5)
dependencies[]  { id, type, title, layers?, fieldsUsed?, unavailable?, included? }
theme?          { id, title, description?, data }   the custom theme item
images?[]       { id, fileName, mimeType, sizeBytes, data(base64) }
notes?[]        plain-words notes from the export
```

`id` values are ids on the install the file came from. They key every
choice an import makes and mean nothing elsewhere.

## What export leaves out

`app-package-sanitize.ts` removes, wherever they sit in the app: any
property named like a credential (`token`, `apiKey`, `secret`,
`password`, `authorization`, ...) or a person (`ownerId`, `createdBy`,
`userId`, `email`, ...), user:password parts of web addresses, and query
parameters that are credentials (`token`, `key`, `sig`, ...). A file link
loses its stored `cachedUrl`, which names the source install. Items the
exporter cannot read are listed by id only. Feature data is never read.

## What import does

1. `parseAppPackage` checks the file's shape and sizes and keeps only the
   fields it knows. An image must start with the bytes of a PNG, JPEG,
   GIF or WebP; its type is taken from the bytes, not from the file.
   A newer `formatVersion` or app `version` than this install knows is
   refused.
2. Every dependency gets one answer: use an item here, create it from the
   file (theme or image), or skip it. The default is an exact title
   match, else what the file carries, else skip.
3. The app is sanitized again, brought to the current schema with
   `migrateCustomAppData`, and rewritten (`app-package-rewrite.ts`): ids
   are swapped, layer keys are matched by key then by name, a source
   whose layer was skipped or has no match is removed with any source
   related through it, any reference that is not one of the chosen items
   is removed, and file links are pointed at the files made here.
4. The result goes through `cleanImportedItemData` and `checkImportedItem`
   (the same checks an organization archive import runs), then
   `ItemsService.create`, which applies the ordinary create rules: the
   contributor role, and every referenced item readable by the importer.
5. If anything fails after the theme or images were made, they are
   removed again.

A widget keeps its `sourceId` when its source was removed, and its legacy
`targetIndex` is set to -1. The runtime finds no source and shows
"Needs a source".

## Field check

`app-package-fields.ts` collects, per source, the field names the app's
widgets read from settings whose names say field (`field`, `valueField`,
`groupBy`, `titleField`, `sortField`, filter clauses, relates, and so on).
A field named only inside an expression is not found, so it is never
reported missing wrongly.
