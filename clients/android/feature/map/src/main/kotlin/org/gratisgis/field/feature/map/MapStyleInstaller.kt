// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import android.graphics.Color
import org.maplibre.android.style.expressions.Expression
import org.maplibre.android.style.layers.CircleLayer
import org.maplibre.android.style.layers.FillLayer
import org.maplibre.android.style.layers.LineLayer
import org.maplibre.android.style.layers.Property
import org.maplibre.android.style.layers.PropertyFactory
import org.maplibre.android.style.layers.SymbolLayer
import org.maplibre.android.style.sources.GeoJsonSource
import org.maplibre.android.style.sources.TileSet
import org.maplibre.android.style.sources.VectorSource
import org.maplibre.android.maps.Style

/**
 * Turns a basemap choice and the collection's layers into a MapLibre
 * [Style.Builder]. The Android-only half of the style code; the rules
 * it follows (which JSON, which colours) are in [BasemapStyles] and
 * [LayerStyle], which have JVM tests.
 */
internal object MapStyleInstaller {

  fun build(
    choice: BasemapChoice,
    content: MapContent,
    visible: Set<String>,
    sketchJson: String,
    deviceJson: String,
    traceJson: Triple<String, String, String> = Triple(MapController.EMPTY, MapController.EMPTY, MapController.EMPTY),
    glyphsUrl: String? = null,
  ): Style.Builder {
    val builder = Style.Builder()
    // Labels need a font server; a style we write ourselves gets the portal's, a style URL brings its own.
    val glyphs = glyphsUrl?.takeIf { content.layers.any { it.paint.labels != null } }
    when (choice) {
      is BasemapChoice.Offline -> builder.fromJson(BasemapStyles.offline(choice.pkg, glyphs))
      is BasemapChoice.Online -> {
        val b = choice.basemap
        if (!b.styleUrl.isNullOrBlank()) builder.fromUri(b.styleUrl) else builder.fromJson(BasemapStyles.onlineRaster(b, glyphs))
      }
      BasemapChoice.NoBasemapHere -> builder.fromJson(BasemapStyles.blank(glyphs))
    }
    // Index 0 is the top of the web map's stack, so add from the bottom up.
    for (spec in content.layers.asReversed()) {
      // A collection that is not on the device draws from the portal's tiles.
      val tiles = content.vectorTiles[spec.id]
      if (tiles != null) {
        builder.withSource(VectorSource(spec.sourceId, TileSet("2.2.0", tiles)))
      } else {
        val source = GeoJsonSource(spec.sourceId)
        source.setGeoJson(content.geoJson[spec.id] ?: MapController.EMPTY)
        builder.withSource(source)
      }
      fun addLayers(sourceId: String, vector: Boolean, suffix: String) {
        val visibility = PropertyFactory.visibility(if (spec.id in visible) Property.VISIBLE else Property.NONE)
        val paint = spec.paint
        val op = paint.opacity.toFloat()
        val renderer = paint.renderer
        fun styled(layer: org.maplibre.android.style.layers.Layer) {
          paint.minZoom?.let { layer.setMinZoom(it.toFloat()) }
          paint.maxZoom?.let { layer.setMaxZoom(it.toFloat()) }
        }
        when (spec.kind) {
          GeometryKind.Polygon -> {
            val fill = FillLayer((spec.fillId + suffix), sourceId).fromTiles(vector).withProperties(
              PropertyFactory.fillColor(colorOf(renderer, paint.polygon.fillColor)),
              PropertyFactory.fillOpacity((paint.polygon.fillOpacity * paint.opacity).toFloat()),
              visibility,
            )
            styled(fill)
            builder.withLayer(fill)
            val outline = LineLayer((spec.outlineId + suffix), sourceId).fromTiles(vector).withProperties(
              PropertyFactory.lineColor(colorOf(renderer, paint.polygon.strokeColor)),
              PropertyFactory.lineWidth(paint.polygon.strokeWidth.toFloat()),
              PropertyFactory.lineOpacity(op),
              PropertyFactory.lineCap(capOf(paint.polygon.strokeCap)),
              PropertyFactory.lineJoin(joinOf(paint.polygon.strokeJoin)),
              visibility,
            )
            if (paint.polygon.strokeDash.isNotEmpty()) {
              outline.setProperties(PropertyFactory.lineDasharray(paint.polygon.strokeDash.map { it.toFloat() }.toTypedArray()))
            }
            styled(outline)
            builder.withLayer(outline)
          }
          GeometryKind.Line -> {
            val line = LineLayer((spec.lineId + suffix), sourceId).fromTiles(vector).withProperties(
              PropertyFactory.lineColor(colorOf(renderer, paint.line.color)),
              PropertyFactory.lineWidth(paint.line.width.toFloat()),
              PropertyFactory.lineOpacity(op),
              PropertyFactory.lineCap(capOf(paint.line.cap)),
              PropertyFactory.lineJoin(joinOf(paint.line.join)),
              visibility,
            )
            if (paint.line.dash.isNotEmpty()) {
              line.setProperties(PropertyFactory.lineDasharray(paint.line.dash.map { it.toFloat() }.toTypedArray()))
            }
            styled(line)
            builder.withLayer(line)
          }
          GeometryKind.Point -> {
            val circle = CircleLayer((spec.circleId + suffix), sourceId).fromTiles(vector).withProperties(
              PropertyFactory.circleColor(colorOf(renderer, paint.point.color)),
              radiusOf(paint),
              PropertyFactory.circleStrokeColor(paint.point.strokeColor),
              PropertyFactory.circleStrokeWidth(paint.point.strokeWidth.toFloat()),
              PropertyFactory.circleOpacity(op),
              PropertyFactory.circleStrokeOpacity(op),
              visibility,
            )
            styled(circle)
            builder.withLayer(circle)
          }
        }
      }
      fun addLabels(sourceId: String, vector: Boolean, suffix: String) {
        val labels = spec.paint.labels ?: return
        val alongLine = labels.alongLine && spec.kind == GeometryKind.Line
        // The portal marks each line and polygon once in the tiles' `labels` layer (tile setting `labelPoints`)
        // and tags the geometry itself `_label_point`: label the geometry only where it is not marked, and the
        // marked ones from their point, so a shape cut by tile edges gets one label, as on the web.
        val fromPoints = vector && !alongLine
        fun symbolLayer(id: String, sourceLayer: String?): SymbolLayer {
        val symbol = SymbolLayer(id, sourceId)
        if (sourceLayer != null) symbol.withSourceLayer(sourceLayer)
        symbol.setProperties(
          PropertyFactory.textField(textFieldOf(labels.template)),
          PropertyFactory.textFont(arrayOf(LABEL_FONT)),
          PropertyFactory.textSize(labels.size.toFloat()),
          PropertyFactory.textAnchor(labels.anchor),
          PropertyFactory.textOffset(arrayOf(labels.offsetX.toFloat(), labels.offsetY.toFloat())),
          PropertyFactory.textAllowOverlap(false),
          PropertyFactory.textPadding(2f),
          PropertyFactory.textColor(labels.color),
          PropertyFactory.textHaloColor(labels.haloColor),
          PropertyFactory.textHaloWidth(labels.haloWidth.toFloat()),
          PropertyFactory.textOpacity(spec.paint.opacity.toFloat()),
          PropertyFactory.visibility(if (spec.id in visible) Property.VISIBLE else Property.NONE),
        )
        if (alongLine) {
          symbol.setProperties(PropertyFactory.symbolPlacement(Property.SYMBOL_PLACEMENT_LINE))
        }
        // The label's own zoom range wins over the layer's; a layer's range still bounds both.
        (labels.minZoom ?: spec.paint.minZoom)?.let { symbol.setMinZoom(it.toFloat()) }
        (labels.maxZoom ?: spec.paint.maxZoom)?.let { symbol.setMaxZoom(it.toFloat()) }
        return symbol
        }
        val own = symbolLayer(spec.labelId + suffix, if (vector) OnlineLayers.SOURCE_LAYER else null)
        if (fromPoints) own.setFilter(Expression.raw("""["!=",["get","${OnlineLayers.LABEL_POINT_PROP}"],true]"""))
        builder.withLayer(own)
        if (fromPoints) builder.withLayer(symbolLayer(spec.labelPointId + suffix, OnlineLayers.LABELS_LAYER))
      }
      addLayers(spec.sourceId, tiles != null, "")
      addLabels(spec.sourceId, tiles != null, "")
      if (tiles != null) {
        // What this phone sent that the tiles do not show yet, drawn the same way over them.
        val overlay = GeoJsonSource(spec.overlaySourceId)
        overlay.setGeoJson(content.geoJson[spec.id] ?: MapController.EMPTY)
        builder.withSource(overlay)
        addLayers(spec.overlaySourceId, false, OVERLAY_SUFFIX)
        addLabels(spec.overlaySourceId, false, OVERLAY_SUFFIX)
      }
    }
    addSketch(builder, sketchJson)
    addDevice(builder, deviceJson)
    addTrace(builder, traceJson)
    return builder
  }

  /** The font the portal serves for labels (`public/basemap/fonts`). */
  private const val LABEL_FONT = "Noto Sans Regular"

  /** A label template as a `text-field` value: plain text stays text, tokens become a MapLibre expression. */
  private fun textFieldOf(template: String): Expression {
    val e = WebMapStyles.labelTextExpression(template)
    return if (e is kotlinx.serialization.json.JsonPrimitive) Expression.literal(e.content) else Expression.raw(e.toString())
  }

  /** A colour (or colour expression) for a paint property: a plain string when nothing is data-driven. */
  private fun colorOf(renderer: LayerRenderer, fallback: String): Expression {
    val e = WebMapStyles.colorExpression(renderer, fallback)
    // Expression.raw takes an array, so a lone colour goes through to-color.
    return Expression.raw(if (e is kotlinx.serialization.json.JsonPrimitive) "[\"to-color\",$e]" else e.toString())
  }

  private fun radiusOf(paint: LayerPaint): org.maplibre.android.style.layers.PropertyValue<*> {
    val e = WebMapStyles.radiusExpression(paint.point.radius, paint.scaleWithZoom)
    return if (e is kotlinx.serialization.json.JsonPrimitive) {
      PropertyFactory.circleRadius(paint.point.radius.toFloat())
    } else {
      PropertyFactory.circleRadius(Expression.raw(e.toString()))
    }
  }

  private fun capOf(cap: String): String = when (cap) {
    "butt" -> Property.LINE_CAP_BUTT
    "square" -> Property.LINE_CAP_SQUARE
    else -> Property.LINE_CAP_ROUND
  }

  private fun joinOf(join: String): String = when (join) {
    "bevel" -> Property.LINE_JOIN_BEVEL
    "miter" -> Property.LINE_JOIN_MITER
    else -> Property.LINE_JOIN_ROUND
  }

  /** A layer over a vector tile source names the layer inside the tiles; over GeoJSON it must not. */
  private fun FillLayer.fromTiles(vector: Boolean): FillLayer = if (vector) withSourceLayer(OnlineLayers.SOURCE_LAYER) else this
  private fun LineLayer.fromTiles(vector: Boolean): LineLayer = if (vector) withSourceLayer(OnlineLayers.SOURCE_LAYER) else this
  private fun CircleLayer.fromTiles(vector: Boolean): CircleLayer = if (vector) withSourceLayer(OnlineLayers.SOURCE_LAYER) else this

  private fun addSketch(builder: Style.Builder, json: String) {
    val source = GeoJsonSource(MapController.SKETCH_SOURCE)
    source.setGeoJson(json)
    builder.withSource(source)
    val accent = Color.parseColor("#e11d48")
    builder.withLayer(
      FillLayer("gg-sketch-fill", MapController.SKETCH_SOURCE).withProperties(
        PropertyFactory.fillColor(accent),
        PropertyFactory.fillOpacity(0.2f),
      ),
    )
    builder.withLayer(
      LineLayer("gg-sketch-line", MapController.SKETCH_SOURCE)
        .withFilter(Expression.not(Expression.has("solid")))
        .withProperties(
          PropertyFactory.lineColor(accent),
          PropertyFactory.lineWidth(3f),
          PropertyFactory.lineDasharray(arrayOf(2f, 1f)),
        ),
    )
    // A road the portal drew for a route: solid, where the straight line between stops is dotted.
    builder.withLayer(
      LineLayer("gg-sketch-solid", MapController.SKETCH_SOURCE)
        .withFilter(Expression.has("solid"))
        .withProperties(
          PropertyFactory.lineColor(accent),
          PropertyFactory.lineWidth(4f),
        ),
    )
    builder.withLayer(
      CircleLayer("gg-sketch-point", MapController.SKETCH_SOURCE)
        .withFilter(Expression.eq(Expression.geometryType(), Expression.literal("Point")))
        .withProperties(
          PropertyFactory.circleColor(accent),
          PropertyFactory.circleRadius(6f),
          PropertyFactory.circleStrokeColor(Color.WHITE),
          PropertyFactory.circleStrokeWidth(2f),
        ),
    )
    // The vertex being moved: a ring round its dot.
    builder.withLayer(
      CircleLayer("gg-sketch-selected", MapController.SKETCH_SOURCE)
        .withFilter(Expression.eq(Expression.get("selected"), Expression.literal(true)))
        .withProperties(
          PropertyFactory.circleColor(Color.TRANSPARENT),
          PropertyFactory.circleRadius(12f),
          PropertyFactory.circleStrokeColor(Color.parseColor("#2563eb")),
          PropertyFactory.circleStrokeWidth(3f),
        ),
    )
  }

  /** A utility network trace: the pipes it found in orange, the valves to close as red dots, the tapped spot as a ring. */
  private fun addTrace(builder: Style.Builder, json: Triple<String, String, String>) {
    val found = GeoJsonSource(MapController.TRACE_SOURCE)
    found.setGeoJson(json.first)
    builder.withSource(found)
    val close = GeoJsonSource(MapController.TRACE_CLOSE_SOURCE)
    close.setGeoJson(json.second)
    builder.withSource(close)
    val tap = GeoJsonSource(MapController.TRACE_TAP_SOURCE)
    tap.setGeoJson(json.third)
    builder.withSource(tap)
    builder.withLayer(
      LineLayer("gg-trace-line", MapController.TRACE_SOURCE).withProperties(
        PropertyFactory.lineColor(Color.parseColor("#f08a00")),
        PropertyFactory.lineWidth(5f),
        PropertyFactory.lineCap(Property.LINE_CAP_ROUND),
        PropertyFactory.lineJoin(Property.LINE_JOIN_ROUND),
      ),
    )
    builder.withLayer(
      CircleLayer("gg-trace-close", MapController.TRACE_CLOSE_SOURCE).withProperties(
        PropertyFactory.circleColor(Color.parseColor("#d62828")),
        PropertyFactory.circleRadius(9f),
        PropertyFactory.circleStrokeColor(Color.WHITE),
        PropertyFactory.circleStrokeWidth(2.5f),
      ),
    )
    builder.withLayer(
      CircleLayer("gg-trace-tap", MapController.TRACE_TAP_SOURCE).withProperties(
        PropertyFactory.circleColor(Color.TRANSPARENT),
        PropertyFactory.circleRadius(11f),
        PropertyFactory.circleStrokeColor(Color.parseColor("#1d4ed8")),
        PropertyFactory.circleStrokeWidth(3f),
      ),
    )
  }

  /** Design 1d: a 12 px info-blue dot inside a 30 px halo at 18 percent. */
  private fun addDevice(builder: Style.Builder, json: String) {
    val source = GeoJsonSource(MapController.DEVICE_SOURCE)
    source.setGeoJson(json)
    builder.withSource(source)
    val blue = Color.parseColor("#2563eb")
    builder.withLayer(
      CircleLayer("gg-device-halo", MapController.DEVICE_SOURCE).withProperties(
        PropertyFactory.circleColor(blue),
        PropertyFactory.circleOpacity(0.18f),
        PropertyFactory.circleRadius(15f),
      ),
    )
    builder.withLayer(
      CircleLayer("gg-device-dot", MapController.DEVICE_SOURCE).withProperties(
        PropertyFactory.circleColor(blue),
        PropertyFactory.circleRadius(6f),
        PropertyFactory.circleStrokeColor(Color.WHITE),
        PropertyFactory.circleStrokeWidth(2f),
      ),
    )
  }
}
