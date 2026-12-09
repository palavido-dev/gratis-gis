---
id: web-apps-move-an-app
title: Move an app to another install
seoTitle: "Export and import a custom web app between installs"
summary: Export a custom app or template to one file and import it on another install, matching its maps and layers there.
category: web-apps
order: 30
complexity: intermediate
tags:
  - web-app
  - custom-app
  - export
  - import
related:
  - web-apps-custom-app
  - web-apps-templates
  - web-apps-themes
---

You can move a custom app, or an app template, from one GratisGIS
install to another. This is how you build an app for someone else, share
a good layout, or move work from a test install to a production one.

## Export

Open the app's page and choose **Export app** (**Export template** on a
template). You need permission to see the app, nothing more. The browser
downloads one file ending in `.gratisgis-app.json`.

The file holds:

- the app's pages, widgets, layout, header and settings;
- the custom theme the app uses, if it uses one;
- the uploaded images the app shows, such as a logo, up to 2 MB each and
  6 MB in all;
- a list of what the app depends on, by name and type: web maps, layers
  (with their field names and types), print templates and the like.

The file carries the app's own text as you wrote it, so read any text
widget or button link before you share it. The file never holds the features in your layers, a password or access
token, or anything about the people on your install. A web address in the
app that carries a key or token in it is exported without that part, and
the notes in the file say so. Add the key back after you import if the
address needs one.

An item you cannot open is listed by its id only. Whoever imports the
file sees that it needs something there and can skip it.

## Import

On the page of any app or template, choose **Import app** and pick the
file. You need permission to create items. Importing always makes a
**new** item that you own. It never changes an app that is already there.

For each thing the app depends on, choose what to do:

- **Use an item here.** The list starts with items of the same type. An
  item with the same name is chosen for you.
- **Create it from the file.** For the theme and the images the file
  carries.
- **Skip.**

When you pick a layer, the import checks the fields the app reads against
it and lists any that are missing, so you know which widgets need a fix.
If the layer you picked has no layer matching one the app used, pick the
right one from the list or skip it.

A widget that reads a skipped layer, or a layer with no match, shows
**Needs a source** instead of a broken page. Open the app in the builder
and choose a layer for it.

Images and themes made from the file start private, like anything you
create. Share them the way you share the app.

## Older files

Each file records the version of its own layout and the version of the
app inside it. A file made before the app format changed still imports:
the app is brought up to date the way opening it does. A file made by a
newer GratisGIS than yours is refused with a message saying so.

## Limits

- The checks that name fields read the settings that hold a field name.
  A field named only inside an expression is not checked.
- Settings tied to a map's own layers, such as per-layer settings in the
  What's Here widget, follow the map you pick. If its layers differ,
  review those widgets.
