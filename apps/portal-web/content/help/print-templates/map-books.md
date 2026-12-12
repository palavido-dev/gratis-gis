---
id: print-templates-map-books
title: Map books
seoTitle: "Make a PDF map book: one page per area, feature or line"
summary: Turn a map into one PDF with a title page, an overview, a map page for each part of the area, and an optional index at the back.
category: print-templates
order: 5
complexity: basic
tags:
  - print
  - pdf
  - map-book
  - atlas
related:
  - print-templates-overview
  - print-templates-print-this-map
  - items-map
---

A **map book** is one PDF made from a map. It has a title page, an
overview page that shows how the pages fit together, a map page for
each part of your area, and, if you want one, an index at the back
that lists features and the page each one is on.

Use it when a single sheet is not enough: a county in sections, a
park system with one page per park, a trail or pipeline that runs
for miles.

## Make one

Before you start, check the map's basemap. A map book downloads every
tile of every page, and some free basemaps (such as the default
OpenStreetMap one) do not allow that. In the map, switch to **Satellite
(US only)** or another basemap that allows it, then save the map. A map
outside the US needs a basemap your administrator adds. If the basemap
cannot be used, the map book window tells you so.

1. Open the map and choose **Make a map book** in the toolbar.

   ![The Make a map book button in the map toolbar](/help/print-templates/map-book-toolbar.png)

2. Pick what to cover:

   ![Choosing what the map book covers](/help/print-templates/map-book-cover-choices.png)

   - **What is on the screen now.** Pages cover the part of the map
     you are looking at.
   - **The area around a layer.** Pages cover only where the layer
     is, such as a county or a project boundary, not the empty
     corners around it.
   - **Each feature on a layer.** One page per park, parcel or site.
     Name each page from a field.
   - **Along a line.** Pages follow each line on a layer (a road, a
     trail, a pipe), with the line kept near the middle of every
     page. The line runs across the page, left to right, or down the
     page, top to bottom, and you can start from the other end. Each
     line is its own strip, up to 50 lines.

     ![Choosing the lines for a strip map](/help/print-templates/map-book-strips.png)
3. Pick the paper, the page direction and how close you want to be,
   for example **1 inch = 400 ft**. The page count updates as you
   choose.

   ![Paper, direction and scale with the page count](/help/print-templates/map-book-setup.png)
4. Look at the preview. For an area book you can click a page to
   leave it out (open water, empty corners) and click it again to
   put it back.

   ![The preview with one page left out](/help/print-templates/map-book-preview.png)
5. Add a title, a subtitle and a date. To add an index, turn it on,
   pick a layer and the field to list. You can list up to 20 layers,
   one field each. Only layers that sit inside a data item with
   several layers can be listed.

   ![Adding an index with a layer and a field](/help/print-templates/map-book-index.png)
6. Choose **Create the book**. You can close the window while it
   works and come back to download it.

   ![A map book being made, with its progress](/help/print-templates/map-book-progress.png)

## What you get

- **The scale is true.** A page at 1 inch = 400 ft measures 400 ft to
  the inch on paper. In an area or line book every page has the same
  scale. In an each-feature book the pages share one scale when the
  features are of similar size (the biggest no more than four times
  the smallest); otherwise each page fits its own feature, and every
  page shows its own scale.
- **Pages overlap a little** so nothing falls in a gap. Choose
  **Small**, **Medium** or **None**.
- **Page numbers in the index are the map page numbers**, the same
  numbers you see in the overview and the preview. They are not the
  numbers of the sheets in the PDF, which also count the title page
  and the overview.
- On a strip map the page turns with the line, so north may point to
  the side rather than the top.

![The overview page of a finished map book](/help/print-templates/map-book-pdf-overview.png)

![One map page of a finished book](/help/print-templates/map-book-pdf-page.png)

![An index page listing features and their pages](/help/print-templates/map-book-pdf-index.png)

## Limits

- A book can have up to 250 pages. Your administrator can change
  this. If a plan makes more, the dialog says how many pages it
  makes and suggests a smaller area or a wider setting (more feet per
  inch). A line book that would pass the limit says it is more than
  250 pages.
- One book is made at a time for each organization. Start another
  after the first one finishes or is cancelled.
- A page can download up to 200 MB of map data. If a page needs more,
  the book stops and tells you which one. Pick a closer setting
  (fewer feet per inch) or a lighter basemap.
- Books are kept for 7 days so you can download them again, then
  they are removed.
- A book cannot use the OpenStreetMap or Carto standard tile servers
  as its basemap. Their rules do not allow bulk downloads. Pick
  another basemap.

## If a book finishes with a warning

- **Some pages may be missing map tiles.** The page numbers are
  listed. Make the book again, or pick a different basemap.
- **A layer did not load.** Its name is listed. Check you can still
  see it on the map.
- **Features outside every page.** They are left out of the index.
  This happens when you left pages out or cover a smaller area than
  the index layer.
- **Pages shortened at bends** (strip books). Where a line turns
  sharply, the page is cut short so the line stays on it.

See also [Print this map](/help/print-templates/print-this-map) for
a single sheet with a title block, legend and scale.
