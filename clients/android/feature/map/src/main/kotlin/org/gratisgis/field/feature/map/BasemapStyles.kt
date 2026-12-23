// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * MapLibre style documents for the basemaps, as plain JSON text. Pure
 * Kotlin so the rules (which source, which layers) are unit tested on
 * the JVM. The feature layers are not here: [MapLayers] adds them after
 * the style loads, so a basemap swap never touches their data.
 *
 * A style URL basemap is not a document at all: the caller hands the URL
 * to MapLibre and adds the layers once it has loaded.
 */
object BasemapStyles {

  /** Source id of the basemap, whatever its kind. */
  const val SOURCE_ID = "gg-basemap"

  private const val BACKGROUND = "#e8e6df"

  /**
   * A prepared package: a Protomaps-schema vector archive read straight
   * from app storage. The `pmtiles://file://` prefix is MapLibre Native's
   * own local-archive form (the path is absolute, so it ends up as
   * `file:///data/...`). No glyphs are declared unless the caller passes
   * the portal's font address (for the feature layers' labels), so the basemap itself draws no text.
   *
   * The archive's layer names are the Protomaps ones (`earth`, `water`,
   * `roads`, ...). The fixture archive uses `transportation` for roads;
   * both spellings are styled so either draws.
   */
  fun offline(pkg: PackageExtent, glyphs: String? = null): String =
    if (pkg.isRaster) offlineRaster(pkg, glyphs) else offlineVector(pkg, glyphs)

  /** An imagery package: raster tiles read straight from the PMTiles file. */
  private fun offlineRaster(pkg: PackageExtent, glyphs: String?): String = style(
    glyphs = glyphs,
    sources = buildJsonObject {
      put(
        SOURCE_ID,
        buildJsonObject {
          put("type", "raster")
          put("url", "pmtiles://file://${pkg.filePath}")
          put("tileSize", 256)
        },
      )
    },
    layers = buildJsonArray {
      add(background())
      add(
        buildJsonObject {
          put("id", "gg-basemap-raster")
          put("type", "raster")
          put("source", SOURCE_ID)
        },
      )
    },
  )

  private fun offlineVector(pkg: PackageExtent, glyphs: String?): String = style(
    glyphs = glyphs,
    sources = buildJsonObject {
      put(
        SOURCE_ID,
        buildJsonObject {
          put("type", "vector")
          put("url", "pmtiles://file://${pkg.filePath}")
          put("attribution", "© OpenStreetMap contributors, © Protomaps")
        },
      )
    },
    layers = buildJsonArray {
      add(background())
      add(fill("earth", "earth", "#ece9e0"))
      add(fill("landuse", "landuse", "#dfe8d3"))
      add(fill("natural", "natural", "#d6e3c8"))
      add(fill("water", "water", "#a9cfe8"))
      add(fill("buildings", "buildings", "#d9d4c7"))
      for (name in listOf("roads", "transportation")) {
        add(line("$name-casing", name, "#c3bdab", 3.5))
        add(line("$name-fill", name, "#ffffff", 2.0))
      }
    },
  )

  /** The web map's basemap as a raster tile template. */
  fun onlineRaster(basemap: OnlineBasemap, glyphs: String? = null): String = style(
    glyphs = glyphs,
    sources = buildJsonObject {
      put(
        SOURCE_ID,
        buildJsonObject {
          put("type", "raster")
          put("tiles", buildJsonArray { add(JsonPrimitive(requireNotNull(basemap.tileUrl))) })
          put("tileSize", 256)
          // Past this level the map stretches the last tile instead of asking for ones that do not exist.
          basemap.maxZoom?.let { put("maxzoom", it) }
          basemap.attribution?.takeIf { it.isNotBlank() }?.let { put("attribution", it) }
        },
      )
    },
    layers = buildJsonArray {
      add(background())
      add(
        buildJsonObject {
          put("id", "gg-basemap-raster")
          put("type", "raster")
          put("source", SOURCE_ID)
        },
      )
    },
  )

  /** No basemap: a plain background, so the layers still read. */
  fun blank(glyphs: String? = null): String = style(
    glyphs = glyphs,
    sources = JsonObject(emptyMap()),
    layers = buildJsonArray { add(background()) },
  )

  private fun style(sources: JsonObject, layers: JsonArray, glyphs: String? = null): String =
    buildJsonObject {
      put("version", 8)
      // Only when the feature layers have labels to draw: the font server is the portal's own.
      if (glyphs != null) put("glyphs", glyphs)
      put("sources", sources)
      put("layers", layers)
    }.toString()

  private fun background(): JsonElement = buildJsonObject {
    put("id", "gg-background")
    put("type", "background")
    put("paint", buildJsonObject { put("background-color", BACKGROUND) })
  }

  private fun fill(id: String, sourceLayer: String, color: String): JsonElement = buildJsonObject {
    put("id", "gg-$id")
    put("type", "fill")
    put("source", SOURCE_ID)
    put("source-layer", sourceLayer)
    put("paint", buildJsonObject { put("fill-color", color) })
  }

  private fun line(id: String, sourceLayer: String, color: String, width: Double): JsonElement = buildJsonObject {
    put("id", "gg-$id")
    put("type", "line")
    put("source", SOURCE_ID)
    put("source-layer", sourceLayer)
    put("layout", buildJsonObject { put("line-cap", "round"); put("line-join", "round") })
    put("paint", buildJsonObject { put("line-color", color); put("line-width", width) })
  }
}
