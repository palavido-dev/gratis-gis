// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

/** One entry of the web map's `data.layers` that points at a data layer. */
data class MapLayerRef(
  val dataLayerId: String,
  val layerKey: String,
  val title: String?,
  val visible: Boolean,
  /**
   * The web map's own look for the layer: its `style`, `renderer`,
   * `opacity` and `scale`, verbatim, so it survives the cache and is
   * translated by [WebMapStyles.parse]. Null when the map gave none.
   */
  val look: JsonObject? = null,
)

/** What the map item says, reduced to what the Android map draws. */
data class MapDescriptor(
  /** Top of the render stack first, as the web map stores them. */
  val layers: List<MapLayerRef>,
  val basemapItemId: String?,
  val basemap: OnlineBasemap?,
  /** Every basemap the org offers that the app can draw, for the picker. */
  val options: List<BasemapOption> = emptyList(),
)

/** A layer the device holds, as the map sees it (from `LayerEntity`). */
data class LocalLayer(
  val dataLayerId: String,
  val layerKey: String,
  val label: String,
  val geometryType: String?,
)

/** One layer to draw, in render order. */
data class MapLayerSpec(
  val dataLayerId: String,
  val layerKey: String,
  val title: String,
  val kind: GeometryKind,
  val visible: Boolean,
  val color: String,
  /** How the web map draws the layer; the plain look of [color] when it does not say. */
  val paint: LayerPaint = LayerPaint.plain(color),
) {
  /** Stable id of the layer on this collection. */
  val id: String get() = "$dataLayerId/$layerKey"
  val sourceId: String get() = "gg-src:$id"
  val fillId: String get() = "gg-fill:$id"
  val outlineId: String get() = "gg-outline:$id"
  val lineId: String get() = "gg-line:$id"
  val circleId: String get() = "gg-circle:$id"
  val labelId: String get() = "gg-label:$id"
  val labelPointId: String get() = "gg-label-pt:$id"

  /**
   * A collection drawn from the portal's tiles carries one more GeoJSON source over them: what this phone
   * captured and sent that the tiles do not show yet. Its layers are the ones above with `:q` added.
   */
  val overlaySourceId: String get() = "gg-qsrc:$id"
  val overlayLayerIds: List<String> get() = styleLayerIds.map { "$it$OVERLAY_SUFFIX" }

  /** Every MapLibre layer id this spec adds, for visibility and queries. */
  val styleLayerIds: List<String>
    get() = when (kind) {
      GeometryKind.Point -> listOf(circleId)
      GeometryKind.Line -> listOf(lineId)
      GeometryKind.Polygon -> listOf(fillId, outlineId)
    }

  /** Every layer id of the spec when it is drawn from tiles: its own and the overlay's. */
  val tiledStyleLayerIds: List<String> get() = styleLayerIds + overlayLayerIds

  /**
   * Every layer a visibility toggle flips: the geometry, and the text labels over it when the layer has
   * any (the ids are only looked up, so a layer without labels is simply not found). Labels are not part
   * of [styleLayerIds] so a tap or a snap never lands on a label.
   */
  val visibilityLayerIds: List<String> get() = tiledStyleLayerIds + listOf(labelId, labelId + OVERLAY_SUFFIX, labelPointId)

  /** The id to query when asking "is anything of this layer under the finger". */
  val hitLayerIds: List<String> get() = styleLayerIds
}

/** Added to a layer id for the overlay of unsent and just-sent features on a tiled layer. */
internal const val OVERLAY_SUFFIX = ":q"

/** What a tap on a feature reports. M3 builds the details screen on it. */
data class IdentifiedFeature(
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
  /** The colour the layer is drawn in, for the details header. */
  val swatch: String? = null,
  /** The layer's name, for the list shown when several features sit under one tap. */
  val layerTitle: String? = null,
  /** A short name for the feature (its name or title field), when it has one. */
  val label: String? = null,
  /** The first answers under the name ("Species: Eastern redbud"), so features of one layer can be told apart. */
  val extras: List<String> = emptyList(),
  /** Every property the tap read from the drawn feature, for the app to name it with. */
  val properties: kotlinx.serialization.json.JsonObject? = null,
  /** How this record itself is drawn (shape and class colour), for the swatch in the tap list. */
  val symbol: RecordSymbol? = null,
  /** Where the feature is, `[west, south, east, north]`, for Zoom in the tap list. */
  val bounds: List<Double>? = null,
)

/** Parsing of the portal's map and basemap items, and the layer order. */
object MapDescriptors {

  /**
   * The data-layer entries of a map item, top of the stack first, and
   * its basemap item id. Group layers, imagery and other sources are
   * not drawn here (they are not downloaded).
   */
  fun parseMapItem(item: JsonObject): Pair<List<MapLayerRef>, String?> {
    val data = item["data"] as? JsonObject ?: return emptyList<MapLayerRef>() to null
    val refs = (data["layers"] as? JsonArray).orEmpty().mapNotNull { el ->
      val layer = el as? JsonObject ?: return@mapNotNull null
      val source = layer["source"] as? JsonObject ?: return@mapNotNull null
      if (source.string("kind") != "data-layer") return@mapNotNull null
      val itemId = source.string("itemId") ?: return@mapNotNull null
      val key = source.string("layerKey") ?: return@mapNotNull null
      MapLayerRef(
        dataLayerId = itemId,
        layerKey = key,
        title = layer.string("title"),
        visible = (layer["visible"] as? JsonPrimitive)?.booleanOrNull ?: true,
        look = lookOf(layer),
      )
    }
    return refs to data.string("basemap")?.takeIf { it.isNotBlank() }
  }

  /**
   * The basemap item's `data` as a raster template or a style URL.
   * A keyed basemap draws only from the copy the server filled the key
   * into. WMS is not drawn on Android yet: that returns null, and the
   * map falls back to "no basemap here" rather than guessing.
   */
  /** The portal's absolute copy of a hosted style, or null when [stored] is already absolute or cannot be served. */
  fun nativeStyleUrl(stored: String, itemId: String?, apiBaseUrl: String?): String? {
    if (itemId.isNullOrBlank() || apiBaseUrl.isNullOrBlank()) return null
    if (!stored.startsWith("/") || stored.startsWith("//")) return null
    return "${apiBaseUrl.trim().trimEnd('/')}/basemaps/$itemId/native-style"
  }

  fun parseBasemapItem(item: JsonObject, itemId: String? = null, apiBaseUrl: String? = null): OnlineBasemap? {
    val data = item["data"] as? JsonObject ?: return null
    val keyed = data["keyed"] != null && data["keyed"] !is JsonNull
    val attribution = data.string("attribution")?.let(::stripTags)
    return when (data.string("kind")) {
      "tile-url" -> {
        val url = (if (keyed) data.string("resolvedTileUrl") else data.string("tileUrl")) ?: return null
        // Vector or raster archive URLs the portal itself would read
        // with its pmtiles protocol are not a tile template.
        if (url.startsWith("pmtiles://") || url.startsWith("cog://")) return null
        OnlineBasemap(tileUrl = url, attribution = attribution, maxZoom = data.zoom("imageryMaxZoom"))
      }
      "style-url" -> {
        val stored = (if (keyed) data.string("resolvedStyleUrl") else data.string("styleUrl")) ?: return null
        // A style kept with addresses relative to the portal is served again by the portal with them made
        // absolute: the map library loads each address as written and cannot resolve those. The address is built
        // from the app's own API address, the one the sign-in is sent to.
        val url = nativeStyleUrl(stored, itemId, apiBaseUrl) ?: stored
        OnlineBasemap(styleUrl = url, attribution = attribution)
      }
      else -> null
    }
  }

  /**
   * The layers to draw, in render order (top first). Map entries come
   * first in the web map's order, then any layer the device holds that
   * the map no longer lists, so nothing downloaded goes missing. A
   * layer without geometry (a table) is dropped. Each layer takes its
   * colour from its place in the list.
   */
  fun orderLayers(refs: List<MapLayerRef>, local: List<LocalLayer>): List<MapLayerSpec> {
    val byKey = local.associateBy { "${it.dataLayerId}/${it.layerKey}" }
    val used = HashSet<String>()
    val ordered = ArrayList<Pair<Triple<LocalLayer, String?, Boolean>, JsonObject?>>()
    for (ref in refs) {
      val key = "${ref.dataLayerId}/${ref.layerKey}"
      val layer = byKey[key] ?: continue
      if (!used.add(key)) continue
      ordered += Triple(layer, ref.title, ref.visible) to ref.look
    }
    for (layer in local.sortedBy { it.label }) {
      val key = "${layer.dataLayerId}/${layer.layerKey}"
      if (used.add(key)) ordered += Triple<LocalLayer, String?, Boolean>(layer, null, true) to null
    }
    var colorIndex = 0
    return ordered.mapNotNull { (entry, look) ->
      val (layer, title, visible) = entry
      val kind = GeometryKind.from(layer.geometryType) ?: return@mapNotNull null
      val color = LayerStyle.colorFor(colorIndex++)
      MapLayerSpec(
        dataLayerId = layer.dataLayerId,
        layerKey = layer.layerKey,
        title = title?.takeIf { it.isNotBlank() } ?: layer.label,
        kind = kind,
        visible = visible,
        color = color,
        paint = (look?.let(WebMapStyles::parse) ?: LayerPaint.plain(color))
          .copy(labels = look?.let(WebMapStyles::parseLabels)),
      )
    }
  }

  /** Cache form of a [MapDescriptor], written whenever it is fetched online. */
  fun encode(d: MapDescriptor): String = buildJsonObject {
    put(
      "layers",
      buildJsonArray {
        d.layers.forEach { l ->
          add(
            buildJsonObject {
              put("dataLayerId", l.dataLayerId)
              put("layerKey", l.layerKey)
              l.title?.let { put("title", it) }
              put("visible", l.visible)
              l.look?.let { put("look", it) }
            },
          )
        }
      },
    )
    d.basemapItemId?.let { put("basemapItemId", it) }
    d.basemap?.let { put("basemap", encodeBasemap(it)) }
    put(
      "options",
      buildJsonArray {
        d.options.forEach { o ->
          add(
            buildJsonObject {
              put("id", o.id)
              put("label", o.label)
              put("basemap", encodeBasemap(o.basemap))
            },
          )
        }
      },
    )
  }.toString()

  private fun encodeBasemap(b: OnlineBasemap) = buildJsonObject {
    b.tileUrl?.let { put("tileUrl", it) }
    b.styleUrl?.let { put("styleUrl", it) }
    b.attribution?.let { put("attribution", it) }
    b.maxZoom?.let { put("maxZoom", it) }
  }

  fun decode(root: JsonObject): MapDescriptor = MapDescriptor(
    layers = (root["layers"] as? JsonArray).orEmpty().mapNotNull { el ->
      val o = el as? JsonObject ?: return@mapNotNull null
      MapLayerRef(
        dataLayerId = o.string("dataLayerId") ?: return@mapNotNull null,
        layerKey = o.string("layerKey") ?: return@mapNotNull null,
        title = o.string("title"),
        visible = (o["visible"] as? JsonPrimitive)?.booleanOrNull ?: true,
        look = o["look"] as? JsonObject,
      )
    },
    basemapItemId = root.string("basemapItemId"),
    basemap = (root["basemap"] as? JsonObject)?.let { decodeBasemap(it) },
    options = (root["options"] as? JsonArray).orEmpty().mapNotNull { el ->
      val o = el as? JsonObject ?: return@mapNotNull null
      BasemapOption(
        id = o.string("id") ?: return@mapNotNull null,
        label = o.string("label") ?: return@mapNotNull null,
        basemap = decodeBasemap(o["basemap"] as? JsonObject ?: return@mapNotNull null),
      )
    },
  )

  private fun decodeBasemap(it: JsonObject) =
    OnlineBasemap(
      tileUrl = it.string("tileUrl"),
      styleUrl = it.string("styleUrl"),
      attribution = it.string("attribution"),
      maxZoom = it.zoom("maxZoom"),
    )

  /** The basemaps the picker lists: each library item the app can draw, labelled by its title. */
  fun basemapOptions(items: List<Pair<String, JsonObject>>, apiBaseUrl: String? = null): List<BasemapOption> =
    items.mapNotNull { (id, item) ->
      val title = item.string("title") ?: return@mapNotNull null
      val basemap = parseBasemapItem(item, id, apiBaseUrl)?.takeIf { it.usable } ?: return@mapNotNull null
      BasemapOption(id, title, basemap)
    }

  /**
   * The basemap a map draws when it names none, the same choice the portal makes for the web: the seeded OpenStreetMap
   * one, else any seeded one, else the first the app can draw. Null when the library has none.
   */
  fun defaultBasemapItem(items: List<Pair<String, JsonObject>>, apiBaseUrl: String? = null): Pair<String, OnlineBasemap>? {
    val drawable = items.mapNotNull { (id, item) ->
      val data = item["data"] as? JsonObject
      val basemap = parseBasemapItem(item, id, apiBaseUrl)?.takeIf { it.usable } ?: return@mapNotNull null
      Triple(id, data?.string("seededKey"), basemap)
    }
    val pick = drawable.firstOrNull { it.second == "osm" } ?: drawable.firstOrNull { it.second != null } ?: drawable.firstOrNull()
    return pick?.let { it.first to it.third }
  }

  /** The parts of a map layer that say how it looks. Null when none are there. */
  private fun lookOf(layer: JsonObject): JsonObject? {
    val keep = listOf("style", "renderer", "opacity", "scale", "labels").mapNotNull { k -> layer[k]?.takeIf { it !is JsonNull }?.let { k to it } }
    return if (keep.isEmpty()) null else JsonObject(keep.toMap())
  }

  /** A zoom level the portal sent, or null when it is missing, not a whole number, or not a sane level. */
  private fun JsonObject.zoom(key: String): Int? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.intOrNull?.takeIf { it in 0..24 }

  private fun JsonObject.string(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull

  private fun stripTags(html: String): String = html.replace(Regex("<[^>]*>"), "").trim()
}

/** The box `[west, south, east, north]` around a set of GeoJSON features, or null. */
object GeoBounds {
  fun ofGeoJsonFeatures(features: List<JsonElement>): List<Double>? {
    var w = Double.POSITIVE_INFINITY
    var s = Double.POSITIVE_INFINITY
    var e = Double.NEGATIVE_INFINITY
    var n = Double.NEGATIVE_INFINITY
    fun visit(el: JsonElement) {
      val arr = el as? JsonArray ?: return
      val first = arr.firstOrNull()
      if (first is JsonPrimitive) {
        val lon = first.contentOrNull?.toDoubleOrNull()
        val lat = (arr.getOrNull(1) as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()
        if (lon != null && lat != null) {
          w = minOf(w, lon); e = maxOf(e, lon); s = minOf(s, lat); n = maxOf(n, lat)
        }
      } else {
        arr.forEach(::visit)
      }
    }
    for (f in features) {
      val geometry = (f as? JsonObject)?.get("geometry") as? JsonObject ?: continue
      visit(geometry["coordinates"] ?: continue)
    }
    return if (w.isFinite() && s.isFinite() && e.isFinite() && n.isFinite()) listOf(w, s, e, n) else null
  }
}
