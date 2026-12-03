// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import android.graphics.Color
import org.maplibre.android.style.expressions.Expression
import org.maplibre.android.style.layers.CircleLayer
import org.maplibre.android.style.layers.FillLayer
import org.maplibre.android.style.layers.LineLayer
import org.maplibre.android.style.layers.Property
import org.maplibre.android.style.layers.PropertyFactory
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
  ): Style.Builder {
    val builder = Style.Builder()
    when (choice) {
      is BasemapChoice.Offline -> builder.fromJson(BasemapStyles.offline(choice.pkg))
      is BasemapChoice.Online -> {
        val b = choice.basemap
        if (!b.styleUrl.isNullOrBlank()) builder.fromUri(b.styleUrl) else builder.fromJson(BasemapStyles.onlineRaster(b))
      }
      BasemapChoice.NoBasemapHere -> builder.fromJson(BasemapStyles.blank())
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
      val visibility = PropertyFactory.visibility(if (spec.id in visible) Property.VISIBLE else Property.NONE)
      val color = Color.parseColor(spec.color)
      when (spec.kind) {
        GeometryKind.Polygon -> {
          builder.withLayer(
            FillLayer(spec.fillId, spec.sourceId).fromTiles(tiles != null).withProperties(
              PropertyFactory.fillColor(color),
              PropertyFactory.fillOpacity(LayerStyle.POLYGON_FILL_OPACITY),
              visibility,
            ),
          )
          builder.withLayer(
            LineLayer(spec.outlineId, spec.sourceId).fromTiles(tiles != null).withProperties(
              PropertyFactory.lineColor(color),
              PropertyFactory.lineWidth(LayerStyle.POLYGON_OUTLINE_WIDTH),
              visibility,
            ),
          )
        }
        GeometryKind.Line -> builder.withLayer(
          LineLayer(spec.lineId, spec.sourceId).fromTiles(tiles != null).withProperties(
            PropertyFactory.lineColor(color),
            PropertyFactory.lineWidth(LayerStyle.LINE_WIDTH),
            PropertyFactory.lineCap(Property.LINE_CAP_ROUND),
            PropertyFactory.lineJoin(Property.LINE_JOIN_ROUND),
            visibility,
          ),
        )
        GeometryKind.Point -> builder.withLayer(
          CircleLayer(spec.circleId, spec.sourceId).fromTiles(tiles != null).withProperties(
            PropertyFactory.circleColor(color),
            PropertyFactory.circleRadius(LayerStyle.POINT_RADIUS),
            PropertyFactory.circleStrokeColor(Color.parseColor(LayerStyle.STROKE_COLOR)),
            PropertyFactory.circleStrokeWidth(LayerStyle.POINT_STROKE),
            visibility,
          ),
        )
      }
    }
    addSketch(builder, sketchJson)
    addDevice(builder, deviceJson)
    return builder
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
      LineLayer("gg-sketch-line", MapController.SKETCH_SOURCE).withProperties(
        PropertyFactory.lineColor(accent),
        PropertyFactory.lineWidth(3f),
        PropertyFactory.lineDasharray(arrayOf(2f, 1f)),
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
