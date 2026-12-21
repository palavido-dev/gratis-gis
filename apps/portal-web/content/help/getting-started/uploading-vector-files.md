---
id: getting-started-uploading-vector-files
title: Uploading a shapefile, GeoJSON or GeoPackage
seoTitle: "Upload a shapefile, GeoJSON or GeoPackage as a data layer"
summary: Create a Data layer item, click Import, and pick a zipped shapefile, a GeoJSON or a GeoPackage. Each layer in the file becomes a layer in the item, and the features load when you click Create item.
category: getting-started
order: 36
complexity: basic
tags:
  - shapefile
  - geojson
  - geopackage
  - upload
  - data-layer
  - ingest
related:
  - getting-started-uploading-csv
  - items-data-layer
---

![Create a new item page with the Data layer card](/help/getting-started/uploading-vector-files-new-item.png)

If you have GIS data from a class, a county site or another program,
it is probably a shapefile, a GeoJSON or a GeoPackage. All three upload
the same way: you create a **Data layer** item, import the file, and
the portal reads the layers, fields and geometry for you.

## Get your file ready

- **Shapefile:** zip it first. A shapefile is several files with the
  same name. Put at least the `.shp`, `.shx`, `.dbf` and `.prj` files
  in one `.zip`. The `.prj` file tells the server which coordinate
  system the data uses, so do not leave it out.
- **GeoJSON:** upload the `.geojson` or `.json` file as it is.
- **GeoPackage:** upload the `.gpkg` file as it is. Only vector tables
  are read. Raster tiles in the same file are skipped.

Shapefile field names are cut to 10 characters. If a column name
looks shortened after the upload, that happened when the shapefile was
made, not in the portal.

## Upload the file

1. Click **Items** in the left sidebar, then **New item**.
2. On **Create a new item**, choose **Data layer**.
3. Enter a **Title**. A description and tags are optional, but they
   help people find the item later.
4. Pick a **Visibility**: **Private**, **Your organization** or
   **Public**. You can change it later from the item page.
5. In **Layers & tables**, click **Import**. Drop your file on the box,
   or click the box to pick it.

   ![Import panel in Layers & tables with the drop box and the list of supported formats](/help/getting-started/uploading-vector-files-import.png)

6. Check the layer list. Each layer in the file appears with its
   geometry type (**POINT**, **LINE** or **POLYGON**). Click **›** on
   a layer to see its fields.

   ![Layers & tables after importing a file, with one point layer listed](/help/getting-started/uploading-vector-files-layers.png)

7. Click **Create item**. The features load into the new item.

If you clicked **Add layer** before **Import**, the imported layer is
added next to the layer you made by hand. It does not replace it.
Delete any empty layer you do not need, with its trash icon, before
you click **Create item**.

## Check the result

You land on the new item's page. Open the **Data** tab to see each
layer with its geometry type and feature count. Compare the count with
the number of features in your file.

![Data tab of a data layer item showing the layer, its feature count, and the Attributes and Map buttons](/help/getting-started/uploading-vector-files-data.png)

- **Attributes** shows the table, so you can check that every field
  came through.
- **Map** shows the features. Check that they sit where you expect. If
  they land far from where they belong, or don't show up at all, the
  coordinate system was missing or wrong. For a shapefile, check that
  the `.prj` file was in the zip.

## A file with more than one layer

A GeoPackage or a File Geodatabase can hold several layers. Every layer
in the file is added to the item. Delete the ones you do not want from
**Layers & tables** before you click **Create item**.

## Other formats

The same **Import** button also reads KML and KMZ (Google Earth),
GeoParquet (`.parquet`) and a zipped File Geodatabase (`.gdb.zip`).
For a spreadsheet with coordinates or addresses, see
[Uploading a CSV](/help/getting-started/uploading-csv).

## Upload another file

The **New item** button is on the **Items** page, not on the item page
you land on after an upload. To start another upload, click **Items**
in the left sidebar, then **New item**.

## What happens next

The data layer is an item you own. Use **Add to map** on the item page
to put it on a map, or **Share** to give other people access.
