---
id: items-open-data
title: Open data pages
seoTitle: "Open data pages: public dataset pages with downloads and an API"
summary: "Turn a public data layer into an open data page with a landing page, a catalog, downloads in four formats, and links to the open APIs."
category: items/data
order: 25
complexity: basic
tags:
  - open-data
  - public
  - downloads
related:
  - items-data-layer
  - reference-api
---

An **open data page** is a public landing page for a data layer. Anyone can open it without signing in, look at the data on a map and in a table, read the field list, and download the data.

## Turn it on

1. Open the data layer and choose **Edit**.
2. Set **Visibility** to **Public** and fill in the **License**. Pick one from the list, such as CC0 or Public domain (US Government work), or type your own.
3. Check **Publish as open data**.
4. Save.

Only the owner and an admin can change the switch. It stays off until someone turns it on, and it turns itself off if the layer stops being public. A layer that is public but not marked open data stays out of the open data pages and out of the public catalog feeds.

## What people see

- The catalog is at `/open`. It has search and tag filters.
- Each layer has its own page at `/open/<item>`, with a map preview, a table of the first rows, the fields, the license, and the date it was last updated.
- Downloads come as **GeoJSON**, **CSV**, **Shapefile** and **File Geodatabase**. Shapefile and File Geodatabase arrive as a zip.
- The page shows the links for the open APIs (OGC API Features and GeoJSON) with a Copy button.
- Search engines can read each page as a dataset (schema.org Dataset).

## Let search engines find your pages

If your organization has its own web address, search engines do not list anything until you allow it.

1. Open **Admin**, then **Landing page**.
2. Under **Search engines**, check **Allow search indexing**.
3. Save.

With it on, search engines like Google can list your open data pages (the catalog and each open data layer), so people can find your data by searching. Only layers marked **Publish as open data** are included. Every other page stays out of search results, and so does anything private. Turn it off again at any time. Search engines decide for themselves if and when they list a page, so it can take days or weeks to show up.

## Limits

- If the layer is clipped to a public area, downloads and previews are clipped the same way. Tables are not offered on a clipped layer.
- Downloads are limited so one person cannot tie up the server. A very large layer may be refused for Shapefile or File Geodatabase; GeoJSON and CSV allow more rows. Operators can change the limits with `OPEN_DOWNLOAD_CONCURRENCY`, `OPEN_DOWNLOAD_MAX_FEATURES` and `OPEN_DOWNLOAD_MAX_GDAL_FEATURES`.
- Form photos are not part of a download.

## For other tools

`/api/public/catalog.json` (the DCAT feed) and the OGC API Records catalog list open data layers only.
