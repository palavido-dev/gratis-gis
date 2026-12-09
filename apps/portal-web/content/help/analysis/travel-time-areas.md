---
id: analysis-travel-time-areas
title: Travel time areas for every place
seoTitle: "Travel time areas for many places at once (drive time polygons)"
summary: Draw a drive, walk or bike time area around every place in a layer and save them as a new layer.
category: analysis/proximity
order: 43
complexity: beginner
tags:
  - analysis
  - travel-time
  - routing
related:
  - analysis-nearest-neighbor
  - analysis-buffer
---

**Travel time areas for every place** draws a travel time area around
each place in a layer, all at once, and saves the areas as a new layer.
Use it to see which stations cover which homes in ten minutes, how many
people live within a twenty minute walk of a clinic, or where two
offices overlap.

For a single place, use **Travel time** in **What's here** on a map.

## Before you start

Travel time has to be set up on your portal, with the areas you work in
downloaded by an admin. If you do not see the button below, it is not
set up yet.

## Run it

1. Open a layer of points, then open **Analyze**.
2. Choose **Travel time areas for every place**.
3. Choose how people travel (driving, walking or cycling), and whether
   you want the area **from each place** or the area that can reach
   **each place**.
4. Pick up to four times, or type your own whole number of minutes from
   1 to 60.
5. Optionally pick a field to name each place by, and give the new layer
   a title.
6. Choose **Draw the areas**.

A layer that is only a table works too, as long as it has a longitude
and a latitude field. You pick them in the same form.

## What you get

A new layer of polygons, one for each place and time. The areas nest:
the 15 minute area contains the 10 minute one. Every area carries the
place it came from (`source_id` and `source_label`), `minutes`,
`travel_by` and `direction`, so you can symbolize, filter and count by
them.

The batch runs in the background. You can close the page; the new layer
appears in your content when it finishes, and coming back to the form
shows how far along it is. **Stop** ends it and saves nothing.

## Limits

- Up to 200 places in one batch. For a bigger layer, make a smaller one with just the places you need first (a filtered derived layer works) and run the batch on that.
- One batch at a time for your organization.
- Places the road data does not reach are left out, and the form tells
  you how many.

## About the times

The times are estimates from road data and typical speeds. They do not
include live traffic or the time of day, so treat them as a guide.
