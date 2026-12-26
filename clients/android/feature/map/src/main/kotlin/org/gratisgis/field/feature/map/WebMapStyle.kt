// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull

/**
 * How a web map layer is coloured, from the map item's `layers[].renderer`
 * (`MapLayerRenderer` in `packages/shared-types/src/map.ts`).
 */
sealed interface LayerRenderer {
  /** One colour for every feature: the layer's style colour. */
  data object Simple : LayerRenderer

  data class UniqueValues(val field: String, val categories: List<Pair<String, String>>) : LayerRenderer

  /** `colors` has `stops.size + 1` entries, the first for input below `stops[0]`. */
  data class ClassBreaks(val field: String, val stops: List<Double>, val colors: List<String>) : LayerRenderer

  data class TimeBins(
    val field: String,
    val boundaries: List<String>,
    val binColors: List<String>,
    val defaultColor: String,
  ) : LayerRenderer
}

data class PointPaint(
  val color: String,
  val radius: Double,
  val strokeColor: String,
  val strokeWidth: Double,
)

data class LinePaint(
  val color: String,
  val width: Double,
  val dash: List<Double>,
  val cap: String,
  val join: String,
)

/**
 * A layer's text labels, from the map item's `layers[].labels` (`MapLayerLabels` in shared-types) and the
 * label zoom range in `layers[].scale`. Present only when labels are on and the template is not empty.
 */
data class LayerLabels(
  /** Handlebars-lite text: `{{field}}` tokens with optional `| upper` / `| lower`, other text verbatim. */
  val template: String,
  val size: Double,
  val color: String,
  val haloColor: String,
  val haloWidth: Double,
  /** One of center, top, bottom, left, right. */
  val anchor: String,
  /** In em, positive Y is down on screen. */
  val offsetX: Double,
  val offsetY: Double,
  /** Follow a line's shape instead of sitting at one point. Only meaningful on a line layer. */
  val alongLine: Boolean,
  val minZoom: Double?,
  val maxZoom: Double?,
)

data class PolygonPaint(
  val fillColor: String,
  val fillOpacity: Double,
  val strokeColor: String,
  val strokeWidth: Double,
  val strokeDash: List<Double>,
  val strokeCap: String,
  val strokeJoin: String,
)

/**
 * What a layer looks like on the map: the web map's own style, renderer,
 * opacity and zoom range, translated. Nothing here decides anything about
 * a feature (which class it falls in is the MapLibre expression's job,
 * evaluated by the renderer, the same expression the web builds).
 *
 * Not drawn yet, so a layer using them looks plainer here than on the web:
 * icon markers (a circle in the layer's colour stands in), 3D extrusion,
 * per-zoom symbology classes, and the layer's attribute filter.
 */
data class LayerPaint(
  /** 0 to 1, multiplied into every fill, stroke and circle alpha. */
  val opacity: Double,
  val minZoom: Double?,
  val maxZoom: Double?,
  /** Circle radii grow and shrink with zoom, as the web does by default. */
  val scaleWithZoom: Boolean,
  val point: PointPaint,
  val line: LinePaint,
  val polygon: PolygonPaint,
  val renderer: LayerRenderer,
  /** Text labels, or null when the layer has none turned on. */
  val labels: LayerLabels? = null,
  /** The author's name for each time bin (blank when unnamed), by bin; empty when the renderer has none. */
  val timeBinLabels: List<String> = emptyList(),
) {
  /** The colour a legend swatch or the details header shows for a layer of [kind]. */
  fun swatchColor(kind: GeometryKind): String = when (kind) {
    GeometryKind.Point -> point.color
    GeometryKind.Line -> line.color
    GeometryKind.Polygon -> polygon.fillColor
  }

  companion object {
    /** The plain look of a layer the web map does not style (decision D7): one colour, fixed sizes. */
    fun plain(color: String): LayerPaint = LayerPaint(
      opacity = 1.0,
      minZoom = null,
      maxZoom = null,
      scaleWithZoom = false,
      point = PointPaint(color, LayerStyle.POINT_RADIUS.toDouble(), LayerStyle.STROKE_COLOR, LayerStyle.POINT_STROKE.toDouble()),
      line = LinePaint(color, LayerStyle.LINE_WIDTH.toDouble(), emptyList(), "round", "round"),
      polygon = PolygonPaint(
        fillColor = color,
        fillOpacity = LayerStyle.POLYGON_FILL_OPACITY.toDouble(),
        strokeColor = color,
        strokeWidth = LayerStyle.POLYGON_OUTLINE_WIDTH.toDouble(),
        strokeDash = emptyList(),
        strokeCap = "round",
        strokeJoin = "round",
      ),
      renderer = LayerRenderer.Simple,
    )
  }
}

/**
 * Reads a web map layer's look and builds the MapLibre expressions for
 * it. The web draws with MapLibre GL JS, Android with MapLibre Native; the
 * expression language is the same, so the colour expressions here are the
 * ones `rendererColor` and `timeBinsColorExpression` build in portal-web
 * (`map-canvas.tsx`, `lib/map-layer-expressions.ts`), and they are handed
 * to the renderer as JSON.
 */
object WebMapStyles {

  /** Zoom to size factor for circle radii, `ZOOM_SCALE_STOPS` in map-canvas.tsx. */
  private val ZOOM_SCALE_STOPS = listOf(3.0 to 0.3, 8.0 to 0.6, 14.0 to 1.0, 18.0 to 1.3)

  /** `dashArrayFor` in shared-types: the presets as MapLibre dash arrays. */
  fun dashArray(style: String?): List<Double> = when (style) {
    "dash" -> listOf(4.0, 2.0)
    "short-dash" -> listOf(2.0, 2.0)
    "long-dash" -> listOf(8.0, 2.0)
    "dot" -> listOf(0.5, 2.0)
    "dash-dot" -> listOf(4.0, 2.0, 0.5, 2.0)
    "dash-dot-dot" -> listOf(4.0, 2.0, 0.5, 2.0, 0.5, 2.0)
    else -> emptyList()
  }

  /**
   * The look of one `layers[]` entry of a map item, or null when it has no
   * style block (the plain look applies). A missing or odd field takes the
   * value the web editor starts a layer with.
   */
  fun parse(layer: JsonObject): LayerPaint? {
    val style = layer["style"] as? JsonObject ?: return null
    val point = style["point"] as? JsonObject
    val line = style["line"] as? JsonObject
    val polygon = style["polygon"] as? JsonObject
    val scale = layer["scale"] as? JsonObject
    val pointColor = point.color("color", DEFAULT_POINT)
    val lineColor = line.color("color", DEFAULT_LINE)
    val fillColor = polygon.color("fillColor", DEFAULT_FILL)
    return LayerPaint(
      opacity = layer.num("opacity")?.coerceIn(0.0, 1.0) ?: 1.0,
      minZoom = scale.num("minZoom"),
      maxZoom = scale.num("maxZoom"),
      scaleWithZoom = (scale?.get("scaleWithZoom") as? JsonPrimitive)?.booleanOrNull ?: true,
      point = PointPaint(
        color = pointColor,
        radius = point.num("radius") ?: 6.0,
        strokeColor = point.color("strokeColor", "#ffffff"),
        strokeWidth = point.num("strokeWidth") ?: 1.5,
      ),
      line = LinePaint(
        color = lineColor,
        width = line.num("width") ?: 3.0,
        dash = dashArray(line.str("dashStyle")),
        cap = line.str("cap").orDefault("round"),
        join = line.str("join").orDefault("round"),
      ),
      polygon = PolygonPaint(
        fillColor = fillColor,
        fillOpacity = (polygon.num("fillOpacity") ?: 0.4).coerceIn(0.0, 1.0),
        strokeColor = polygon.color("strokeColor", fillColor),
        strokeWidth = polygon.num("strokeWidth") ?: 2.0,
        strokeDash = dashArray(polygon.str("strokeDashStyle")),
        strokeCap = polygon.str("strokeCap").orDefault("round"),
        strokeJoin = polygon.str("strokeJoin").orDefault("round"),
      ),
      renderer = parseRenderer(layer["renderer"] as? JsonObject),
      timeBinLabels = parseTimeBinLabels(layer["renderer"] as? JsonObject),
    )
  }

  /** Smallest label and halo a field app draws, as in `FIELD_LABEL_MIN_SIZE` in shared-types. */
  private const val FIELD_LABEL_MIN_SIZE = 15.0
  private const val FIELD_LABEL_MIN_HALO = 2.0

  private val LABEL_ANCHORS = setOf("center", "top", "bottom", "left", "right")

  /**
   * The text labels of one `layers[]` entry, or null when labels are off or the template is blank. A missing
   * or odd field takes the value the web editor starts a layer with (`DEFAULT_LAYER_LABELS`).
   */
  fun parseLabels(layer: JsonObject): LayerLabels? {
    val labels = layer["labels"] as? JsonObject ?: return null
    if ((labels["enabled"] as? JsonPrimitive)?.booleanOrNull != true) return null
    val template = labels.str("template")?.takeIf { it.isNotBlank() } ?: return null
    val scale = layer["scale"] as? JsonObject
    return LayerLabels(
      template = template,
      size = (labels.num("size") ?: 16.0).coerceIn(FIELD_LABEL_MIN_SIZE, 72.0),
      color = labels.color("color", "#111827"),
      haloColor = labels.color("haloColor", "#ffffff"),
      haloWidth = (labels.num("haloWidth") ?: 2.5).coerceAtLeast(FIELD_LABEL_MIN_HALO),
      anchor = labels.str("anchor")?.takeIf { it in LABEL_ANCHORS } ?: "top",
      offsetX = labels.num("offsetX") ?: 0.0,
      offsetY = labels.num("offsetY") ?: 1.1,
      alongLine = labels.str("placement") == "line",
      minZoom = scale.num("labelsMinZoom"),
      maxZoom = scale.num("labelsMaxZoom"),
    )
  }

  private val LABEL_TOKEN = Regex("""\{\{\s*([\w.-]+)\s*(?:\|\s*([\w.-]+)(?:\s*:\s*([^}]+))?\s*)?\}\}""")

  /**
   * `templateToExpression` in portal-web `map-canvas.tsx`: the label template as a MapLibre text expression.
   * `"Site {{name}}"` becomes `["concat", "Site ", ["to-string", ["get", "name"]]]`. A template with no token
   * is plain text (a JSON string). `upper` and `lower` are honoured; any other formatter shows the raw value,
   * as the popup still formats it on tap.
   */
  fun labelTextExpression(template: String): JsonElement {
    val parts = ArrayList<JsonElement>()
    var last = 0
    for (m in LABEL_TOKEN.findAll(template)) {
      if (m.range.first > last) parts.add(JsonPrimitive(template.substring(last, m.range.first)))
      val base = arr(JsonPrimitive("to-string"), arr(JsonPrimitive("get"), JsonPrimitive(m.groupValues[1])))
      val shown = when (m.groupValues[2].lowercase()) {
        "upper" -> arr(JsonPrimitive("upcase"), base)
        "lower" -> arr(JsonPrimitive("downcase"), base)
        // The web's `number-format` needs an options object that the iOS bridge silently drops, so both apps
        // write the value read as a number plainly (no thousands separator) and show the same text.
        "number" -> arr(JsonPrimitive("to-string"), arr(JsonPrimitive("to-number"), arr(JsonPrimitive("get"), JsonPrimitive(m.groupValues[1]))))
        else -> base
      }
      // A value that is only the stand-in for a picture too big for this phone is no label: it is left empty.
      parts.add(arr(JsonPrimitive("case"), arr(JsonPrimitive("=="), base, JsonPrimitive(org.gratisgis.field.core.engine.OversizedInline.MARKER)), JsonPrimitive(""), shown))
      last = m.range.last + 1
    }
    if (last < template.length) parts.add(JsonPrimitive(template.substring(last)))
    if (parts.isEmpty()) return JsonPrimitive("")
    if (parts.size == 1 && parts[0] is JsonPrimitive) return parts[0]
    return buildJsonArray {
      add(JsonPrimitive("concat"))
      parts.forEach { add(it) }
    }
  }

  /** `bins[].label` of a time-bins renderer, one entry per bin that has a colour (blank when unnamed). */
  private fun parseTimeBinLabels(r: JsonObject?): List<String> {
    if (r?.str("kind") != "time-bins") return emptyList()
    return (r["bins"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonObject)?.takeIf { o -> o.str("color") != null }?.str("label")?.trim().orEmpty() }
  }

  private fun parseRenderer(r: JsonObject?): LayerRenderer {
    if (r == null) return LayerRenderer.Simple
    val field = r.str("field")
    return when (r.str("kind")) {
      "unique-values" -> {
        val cats = (r["categories"] as? JsonArray).orEmpty().mapNotNull { el ->
          val o = el as? JsonObject ?: return@mapNotNull null
          val value = o.str("value") ?: return@mapNotNull null
          val color = o.str("color") ?: return@mapNotNull null
          value to color
        }
        if (field.isNullOrEmpty() || cats.isEmpty()) LayerRenderer.Simple else LayerRenderer.UniqueValues(field, cats)
      }
      "class-breaks" -> {
        val stops = (r["stops"] as? JsonArray).orEmpty().map { (it as? JsonPrimitive)?.doubleOrNull ?: Double.NaN }
        val colors = (r["colors"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        if (field.isNullOrEmpty()) LayerRenderer.Simple else LayerRenderer.ClassBreaks(field, stops, colors)
      }
      "time-bins" -> {
        val boundaries = (r["boundaries"] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
        val bins = (r["bins"] as? JsonArray).orEmpty().mapNotNull { ((it as? JsonObject)?.str("color")) }
        val default = r.str("defaultColor")
        if (field.isNullOrEmpty() || default == null) LayerRenderer.Simple
        else LayerRenderer.TimeBins(field, boundaries, bins, default)
      }
      else -> LayerRenderer.Simple
    }
  }

  /**
   * The colour a feature gets: [fallback] for the simple renderer, or the
   * renderer's own expression with [fallback] for what it does not cover.
   * [fallback] is a CSS colour string. The result is a MapLibre
   * expression as JSON, or just the colour when nothing is data-driven.
   */
  fun colorExpression(renderer: LayerRenderer, fallback: String): JsonElement {
    val fb = JsonPrimitive(fallback)
    return when (renderer) {
      LayerRenderer.Simple -> fb
      is LayerRenderer.UniqueValues -> {
        // MapLibre rejects a match with a repeated label: the first one wins.
        val seen = HashSet<String>()
        val cats = renderer.categories.filter { seen.add(it.first) }
        buildJsonArray {
          add(JsonPrimitive("match"))
          add(arr(JsonPrimitive("to-string"), arr(JsonPrimitive("get"), JsonPrimitive(renderer.field))))
          for ((value, color) in cats) {
            add(JsonPrimitive(value))
            add(JsonPrimitive(color))
          }
          add(fb)
        }
      }
      is LayerRenderer.ClassBreaks -> {
        val classes = normalizeClassBreaks(renderer.stops, renderer.colors) ?: return fb
        buildJsonArray {
          add(JsonPrimitive("step"))
          add(arr(JsonPrimitive("to-number"), arr(JsonPrimitive("get"), JsonPrimitive(renderer.field))))
          add(JsonPrimitive(classes.second[0]))
          for (i in classes.first.indices) {
            add(JsonPrimitive(classes.first[i]))
            add(JsonPrimitive(classes.second[i + 1]))
          }
        }
      }
      is LayerRenderer.TimeBins -> {
        val ok = renderer.boundaries.isNotEmpty() && renderer.binColors.size == renderer.boundaries.size + 1
        if (!ok) return fb
        val prop = arr(JsonPrimitive("get"), JsonPrimitive(renderer.field))
        buildJsonArray {
          add(JsonPrimitive("case"))
          add(arr(JsonPrimitive("!"), arr(JsonPrimitive("has"), JsonPrimitive(renderer.field))))
          add(JsonPrimitive(renderer.defaultColor))
          add(arr(JsonPrimitive("!="), arr(JsonPrimitive("typeof"), prop), JsonPrimitive("string")))
          add(JsonPrimitive(renderer.defaultColor))
          for (i in renderer.boundaries.indices) {
            add(arr(JsonPrimitive("<"), prop, JsonPrimitive(renderer.boundaries[i])))
            add(JsonPrimitive(renderer.binColors[i]))
          }
          add(JsonPrimitive(renderer.binColors[renderer.boundaries.size]))
        }
      }
    }
  }

  /**
   * `normalizeClassBreaks` in portal-web `lib/renderer-classes.ts`: stops
   * sorted and made strictly ascending (MapLibre's `step` rejects anything
   * else), each carrying the colour that follows it. Null when the renderer
   * is not fully set up.
   */
  fun normalizeClassBreaks(stops: List<Double>, colors: List<String>): Pair<List<Double>, List<String>>? {
    if (stops.isEmpty() || colors.size != stops.size + 1) return null
    val pairs = stops.mapIndexed { i, stop -> Triple(stop, colors[i + 1], i) }
      .filter { it.first.isFinite() }
      .sortedWith(compareBy({ it.first }, { it.third }))
    val outStops = ArrayList<Double>()
    val outColors = arrayListOf(colors[0])
    for (p in pairs) {
      if (outStops.isNotEmpty() && outStops.last() == p.first) continue
      outStops += p.first
      outColors += p.second
    }
    if (outStops.isEmpty()) return null
    return outStops to outColors
  }

  /** A circle radius as a zoom-scaled expression, or the plain number, as `zoomScaleNumber` does. */
  fun radiusExpression(base: Double, scaleWithZoom: Boolean): JsonElement {
    if (!scaleWithZoom) return JsonPrimitive(base)
    return buildJsonArray {
      add(JsonPrimitive("interpolate"))
      add(arr(JsonPrimitive("linear")))
      add(arr(JsonPrimitive("zoom")))
      for ((z, k) in ZOOM_SCALE_STOPS) {
        add(JsonPrimitive(z))
        add(JsonPrimitive(base * k))
      }
    }
  }

  private fun arr(vararg items: JsonElement): JsonArray = JsonArray(items.toList())

  private const val DEFAULT_POINT = "#2563eb"
  private const val DEFAULT_LINE = "#2563eb"
  private const val DEFAULT_FILL = "#2563eb"

  private fun JsonObject?.str(key: String): String? =
    (this?.get(key) as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.contentOrNull

  private fun JsonObject?.num(key: String): Double? = (this?.get(key) as? JsonPrimitive)?.doubleOrNull

  private fun JsonObject?.color(key: String, default: String): String = str(key)?.takeIf { it.isNotBlank() } ?: default

  private fun String?.orDefault(default: String): String = this?.takeIf { it.isNotBlank() } ?: default
}
