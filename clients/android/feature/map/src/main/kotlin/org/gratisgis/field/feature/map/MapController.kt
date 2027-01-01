// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import android.graphics.PointF
import android.graphics.RectF
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.maplibre.android.geometry.LatLng
import org.maplibre.android.maps.MapLibreMap
import org.maplibre.android.maps.Style
import org.maplibre.android.style.sources.GeoJsonSource

/**
 * What the capture flow (M2) and the details screen (M3) use to talk to
 * the map. One per [MapScreen]; pass your own to keep hold of it.
 *
 * Everything here is main thread only, like MapLibre itself.
 */
class MapController {

  internal var map: MapLibreMap? = null
  internal var style: Style? = null
  internal var view: android.view.View? = null

  /** The layers on screen, top first, and which of them are switched on. */
  internal var layers: List<MapLayerSpec> = emptyList()
  internal val visible = HashSet<String>()

  /** Tile URL template per layer id, for a collection drawn from the portal; empty for a downloaded one. */
  internal var vectorTiles: Map<String, String> = emptyMap()

  /** The portal tile URL a layer draws from, or null when it draws from the device (for tests). */
  fun vectorTileUrl(specId: String): String? = vectorTiles[specId]

  private val _visibleLayers = MutableStateFlow<Set<String>>(emptySet())

  /** The ids of the layers switched on right now, for a list that shows only what the map shows. */
  val visibleLayers: StateFlow<Set<String>> get() = _visibleLayers

  internal fun publishVisible() {
    _visibleLayers.value = visible.toSet()
  }

  /** The ids of the layers on screen, top first (for tests). */
  fun layerIds(): List<String> = layers.map { it.id }

  private var sketchJson: String = EMPTY
  private var deviceJson: String = EMPTY

  private val _center = MutableStateFlow<LatLon?>(null)

  /** The middle of the visible map, updated when the camera stops. */
  val cameraCenter: StateFlow<LatLon?> get() = _center

  private val _framedFor = MutableStateFlow<String?>(null)

  /**
   * The collection the map was last put where it belongs for (the remembered view, or its data), or null while
   * it is being framed or when no map is up. One controller serves every collection, so a move meant for the
   * record, such as a resumed draft's point, waits for its own collection, or the framing would undo it.
   */
  val framedFor: StateFlow<String?> get() = _framedFor

  internal fun setFramedFor(collectionId: String?) {
    _framedFor.value = collectionId
  }

  private val _bearing = MutableStateFlow(0.0)
  val bearing: StateFlow<Double> get() = _bearing

  private val _zoom = MutableStateFlow(0.0)
  val zoom: StateFlow<Double> get() = _zoom

  private val _layerRefreshes = MutableStateFlow(0)

  /** Counts every [refreshLayer] (an edit, a move, a delete or a new capture landed), so a list of records knows to read again. */
  val layerRefreshes: StateFlow<Int> get() = _layerRefreshes

  private val refreshes = MutableSharedFlow<Pair<String, String>>(extraBufferCapacity = 16)

  /** (dataLayerId, layerKey) of layers whose source must be re-read from Room. */
  internal val refreshRequests: SharedFlow<Pair<String, String>> get() = refreshes

  /**
   * True while a crosshair is up for placing: a tap on the map then moves the map so the tapped spot
   * sits under the crosshair (instead of opening the feature under the finger). Set by the capture screens.
   */
  var tapToPlace: Boolean = false

  /** Moves the map so [position] is under the crosshair. Main thread only. */
  internal fun panTo(position: LatLng) {
    map?.animateCamera(org.maplibre.android.camera.CameraUpdateFactory.newLatLng(position))
  }

  /** Whether the pin snaps to what is drawn (the "Snap to features" preference). */
  var snapEnabled: Boolean = true
    set(value) {
      field = value
      _snap.value = if (value) snapNow(_center.value) else null
    }

  private val _snap = MutableStateFlow<Snapping.Hit?>(null)

  /** Where the pin in the middle of the map would snap right now, or null; follows the camera. */
  val snap: StateFlow<Snapping.Hit?> get() = _snap

  private var drawing: Snapping.Shape? = null

  /**
   * The line or polygon being drawn, which no layer shows yet: the pin snaps to its earlier vertices
   * and edges too (not the last vertex or last edge), so a shape can close on its own first vertex.
   * Pass the vertices placed so far; an empty list clears it.
   */
  fun setDrawing(vertices: List<LatLon>) {
    drawing = Snapping.drawingShape(vertices)
    _snap.value = if (snapEnabled) snapNow(_center.value) else null
  }

  /**
   * [position], rounded like a snap, and moved onto the nearest drawn vertex or edge when snapping
   * is on and one is close. Rounding the unsnapped pin too means a vertex snapped onto later is the
   * same coordinate, not one a few nanodegrees off.
   */
  fun snapped(position: LatLon?): LatLon? {
    if (position == null) return null
    if (!snapEnabled) return Snapping.round(position)
    return Snapping.round(snapNow(position)?.position ?: position)
  }

  private val _cameraStops = MutableStateFlow(0)

  /** Counts every time the camera comes to rest (a pan, a zoom, a turn), so a list of what is in view knows to look again. */
  val cameraStops: StateFlow<Int> get() = _cameraStops

  /**
   * The part of the map on screen as a [ViewArea], leaving out [bottomInsetPx] at the bottom (a sheet over the map), or
   * null when there is no map yet. Main thread only.
   */
  fun viewArea(bottomInsetPx: Int = 0): ViewArea? {
    val m = map ?: run { viewAreaProblem = "no map"; return null }
    val v = view ?: run { viewAreaProblem = "no view"; return null }
    val w = v.width.toFloat()
    if (w <= 0f || v.height <= 0) { viewAreaProblem = "view is ${v.width}x${v.height}"; return null }
    // A sheet taller than the map would leave nothing: then the whole view is what the list reads.
    val h = (v.height - bottomInsetPx).toFloat().takeIf { it > 0f } ?: v.height.toFloat()
    val corners = runCatching {
      val projection = m.projection
      val at = { x: Float, y: Float -> projection.fromScreenLocation(PointF(x, y)).let { LatLon(it.latitude, it.longitude) } }
      listOf(at(0f, 0f), at(w, 0f), at(w, h), at(0f, h))
    }
    corners.getOrNull()?.let { viewAreaProblem = null; return ViewArea(it) }
    // The pixel conversion failed: the map's own visible region is a little larger (the sheet is not left out) but is a view.
    val region = runCatching {
      val r = m.projection.visibleRegion
      listOf(r.farLeft, r.farRight, r.nearRight, r.nearLeft).map { c -> checkNotNull(c) { "no corner" }.let { LatLon(it.latitude, it.longitude) } }
    }
    region.getOrNull()?.let { viewAreaProblem = null; return ViewArea(it) }
    viewAreaProblem = "projection failed: ${corners.exceptionOrNull()} / ${region.exceptionOrNull()}"
    return null
  }

  /** Why the last [viewArea] had no answer, for the log. Null when it had one. */
  @Volatile var viewAreaProblem: String? = null
    private set

  internal fun cameraMoved(center: LatLon?, bearing: Double, zoom: Double) {
    _cameraStops.value += 1
    _center.value = center
    _bearing.value = bearing
    _zoom.value = zoom
    _snap.value = if (snapEnabled) snapNow(center) else null
  }

  /** What [position] snaps to among the visible layers' rendered features. Main thread only. */
  private fun snapNow(position: LatLon?): Snapping.Hit? {
    val m = map ?: return null
    if (position == null) return null
    val density = view?.resources?.displayMetrics?.density ?: return null
    return runCatching {
      val radius = Snapping.RADIUS_DP * density
      val at = m.projection.toScreenLocation(LatLng(position.lat, position.lon))
      val ids = layers.filter { it.id in visible }.flatMap { it.styleLayerIds }.toTypedArray()
      val own = drawing
      if (ids.isEmpty() && own == null) return null
      val rect = RectF(at.x - radius, at.y - radius, at.x + radius, at.y + radius)
      val rendered = if (ids.isEmpty()) emptyList() else m.queryRenderedFeatures(rect, *ids).mapNotNull { Snapping.shapeOf(it.toJson()) }
      val shapes = if (own != null) rendered + own else rendered
      Snapping.nearest(
        at.x, at.y, shapes, radius,
        project = { p -> m.projection.toScreenLocation(LatLng(p.lat, p.lon)).let { it.x to it.y } },
        unproject = { x, y -> m.projection.fromScreenLocation(PointF(x, y)).let { LatLon(it.latitude, it.longitude) } },
      )
    }.getOrNull()
  }

  /**
   * Draw a temporary shape over the layers: the thing being placed.
   * [geoJson] is a GeoJSON `FeatureCollection`: points draw as dots,
   * lines and polygon outlines as lines, polygons with a light fill.
   * See [MapSketch] for a builder.
   */
  fun setSketch(geoJson: String) {
    sketchJson = geoJson
    ifMain { (liveSource(SKETCH_SOURCE))?.setGeoJson(geoJson) }
  }

  fun clearSketch() = setSketch(EMPTY)

  /**
   * A source of the style now showing, or null when there is none. A
   * style that is being replaced (or an activity being torn down)
   * refuses `getSource` with an exception, and a late call from a
   * screen leaving must not crash the app over a sketch nobody sees.
   */
  private fun liveSource(id: String): GeoJsonSource? =
    runCatching { style?.getSource(id) as? GeoJsonSource }.getOrNull()

  /**
   * Set while a utility network trace is on: a tap on the map then asks for a trace at that spot (latitude,
   * longitude, and how many metres a finger's width covers) instead of opening a feature's details.
   */
  var onTraceTap: ((lat: Double, lon: Double, reachMetres: Double) -> Unit)? = null

  private var traceHighlightJson: String = EMPTY
  private var traceCloseJson: String = EMPTY
  private var traceTapJson: String = EMPTY

  /**
   * What a trace draws over the map: the pipes it found ([highlight]), the valves to close ([close]), both GeoJSON
   * feature collections, and the spot that was tapped ([tap]). Null clears that part.
   */
  fun setTrace(highlight: String?, close: String?, tap: LatLon?) {
    traceHighlightJson = highlight ?: EMPTY
    traceCloseJson = close ?: EMPTY
    traceTapJson = if (tap == null) EMPTY else MapSketch.points(listOf(tap))
    ifMain {
      liveSource(TRACE_SOURCE)?.setGeoJson(traceHighlightJson)
      liveSource(TRACE_CLOSE_SOURCE)?.setGeoJson(traceCloseJson)
      liveSource(TRACE_TAP_SOURCE)?.setGeoJson(traceTapJson)
    }
  }

  internal fun traceJsonNow(): Triple<String, String, String> = Triple(traceHighlightJson, traceCloseJson, traceTapJson)

  /** The device's own position, drawn as a blue dot. Null removes it. M2 feeds this. */
  fun setDeviceLocation(position: LatLon?) {
    deviceJson = if (position == null) EMPTY else MapSketch.points(listOf(position))
    ifMain { (liveSource(DEVICE_SOURCE))?.setGeoJson(deviceJson) }
  }

  /** Re-read one layer's features from Room and redraw it (after an edit lands). */
  fun refreshLayer(dataLayerId: String, layerKey: String) {
    _layerRefreshes.value += 1
    refreshes.tryEmit(dataLayerId to layerKey)
  }

  /**
   * Keep the map's logical centre (where the pin sits) in the part of the screen a sheet leaves
   * free: [bottomPx] of the bottom is not part of the viewport. Zero removes it.
   */
  fun setBottomPadding(bottomPx: Int) {
    ifMain { map?.setPadding(0, 0, 0, bottomPx) }
  }

  fun zoomIn() {
    ifMain { map?.animateCamera(org.maplibre.android.camera.CameraUpdateFactory.zoomIn()) }
  }

  fun zoomOut() {
    ifMain { map?.animateCamera(org.maplibre.android.camera.CameraUpdateFactory.zoomOut()) }
  }

  fun resetNorth() {
    map?.animateCamera(org.maplibre.android.camera.CameraUpdateFactory.bearingTo(0.0))
  }

  /**
   * Frame [box] (`[west, south, east, north]`) with room round it. A box with no span, one
   * point, centres on it at a working zoom instead.
   */
  fun fitBounds(box: List<Double>, bottomInsetPx: Int = 0) {
    if (box.size != 4) return
    ifMain {
      val m = map ?: return@ifMain
      val spanned = (box[2] - box[0]) > 1e-4 || (box[3] - box[1]) > 1e-4
      if (!spanned) {
        // One move, not two: a second animateCamera would cut the first short. The centre sits lower than the
        // point by half the inset, so the point shows in the part the sheet leaves uncovered.
        val lat = (box[1] + box[3]) / 2
        val lon = (box[0] + box[2]) / 2
        val zoomTo = 17.0
        var centreLat = lat
        if (bottomInsetPx > 0) {
          val worldPx = 512.0 * Math.pow(2.0, zoomTo)
          val rad = Math.toRadians(lat)
          val y = Math.log(Math.tan(Math.PI / 4 + rad / 2))
          // The map's world size is in dp, the inset in pixels.
          val insetDp = bottomInsetPx / (view?.resources?.displayMetrics?.density ?: 1f).toDouble()
          val shifted = y - (insetDp / 2.0) * (2 * Math.PI / worldPx)
          centreLat = Math.toDegrees(2 * Math.atan(Math.exp(shifted)) - Math.PI / 2)
        }
        m.animateCamera(org.maplibre.android.camera.CameraUpdateFactory.newLatLngZoom(LatLng(centreLat, lon), zoomTo))
        return@ifMain
      }
      val bounds = org.maplibre.android.geometry.LatLngBounds.Builder()
        .include(LatLng(box[1], box[0]))
        .include(LatLng(box[3], box[2]))
        .build()
      m.animateCamera(org.maplibre.android.camera.CameraUpdateFactory.newLatLngBounds(bounds, 96, 160, 96, 160 + bottomInsetPx))
    }
  }

  /** Put the camera back at a view taken earlier from [center], [zoom] and [bearing] (the list's "Back to the previous view"). */
  fun restoreCamera(center: LatLon, zoom: Double, bearing: Double) {
    val position = org.maplibre.android.camera.CameraPosition.Builder()
      .target(LatLng(center.lat, center.lon))
      .zoom(zoom)
      .bearing(bearing)
      .build()
    ifMain { map?.animateCamera(org.maplibre.android.camera.CameraUpdateFactory.newCameraPosition(position)) }
  }

  /**
   * The zoom to move to when showing a place: at least [atLeast], otherwise where the map is, but
   * never past [FOCUS_MAX_ZOOM], so going to a place or a feature does not stay at a zoom too tight
   * to be of any use.
   */
  fun focusZoom(atLeast: Double): Double = focusZoom(zoom.value, atLeast)

  /** Move the camera over [position], keeping the zoom unless [zoom] is given. */
  fun centerOn(position: LatLon, zoom: Double? = null) {
    val update = if (zoom != null) {
      org.maplibre.android.camera.CameraUpdateFactory.newLatLngZoom(LatLng(position.lat, position.lon), zoom)
    } else {
      org.maplibre.android.camera.CameraUpdateFactory.newLatLng(LatLng(position.lat, position.lon))
    }
    ifMain { map?.animateCamera(update) }
  }

  internal fun sketchJsonNow(): String = sketchJson
  internal fun deviceJsonNow(): String = deviceJson

  /**
   * Every feature under [screen] (within [radiusPx]), from every visible layer, top layer first, each once. A
   * point inside a park polygon gives both, so the person can pick the one they meant.
   */
  internal fun identifyAllAt(screen: PointF, radiusPx: Float): List<IdentifiedFeature> {
    val m = map ?: return emptyList()
    val rect = RectF(screen.x - radiusPx, screen.y - radiusPx, screen.x + radiusPx, screen.y + radiusPx)
    val out = ArrayList<IdentifiedFeature>()
    val seen = HashSet<String>()
    for (spec in layers) {
      if (spec.id !in visible) continue
      val hitIds = if (vectorTiles[spec.id] != null) spec.tiledStyleLayerIds else spec.hitLayerIds
      for (hit in m.queryRenderedFeatures(rect, *hitIds.toTypedArray())) {
        val gid = runCatching { hit.getStringProperty("_global_id") }.getOrNull() ?: hit.id() ?: continue
        // A polygon is a fill and an outline: one feature, one row.
        if (!seen.add("${spec.id}|$gid")) continue
        val label = listOf("name", "title", "label").firstNotNullOfOrNull { key ->
          runCatching { hit.getStringProperty(key) }.getOrNull()?.takeIf { it.isNotBlank() }
        }
        val props = runCatching { kotlinx.serialization.json.Json.parseToJsonElement(hit.properties().toString()) as? kotlinx.serialization.json.JsonObject }.getOrNull()
        out += IdentifiedFeature(spec.dataLayerId, spec.layerKey, gid, spec.paint.swatchColor(spec.kind), spec.title, label,
          properties = props, symbol = RecordSymbols.of(spec, props), bounds = boundsOf(runCatching { hit.geometry()?.toJson() }.getOrNull()))
      }
    }
    return out
  }

  /** The box round a drawn feature's geometry (the tile's part of it: a long line or big area may be clipped), `[west, south, east, north]`, or null when it has none. */
  private fun boundsOf(json: String?): List<Double>? {
    if (json == null) return null
    val coords = (runCatching { kotlinx.serialization.json.Json.parseToJsonElement(json) as? kotlinx.serialization.json.JsonObject }.getOrNull())?.get("coordinates") ?: return null
    var w = Double.MAX_VALUE; var s = Double.MAX_VALUE; var e = -Double.MAX_VALUE; var n = -Double.MAX_VALUE
    fun walk(el: kotlinx.serialization.json.JsonElement) {
      val arr = el as? kotlinx.serialization.json.JsonArray ?: return
      val first = arr.firstOrNull()
      if (first is kotlinx.serialization.json.JsonPrimitive) {
        val lon = (arr.getOrNull(0) as? kotlinx.serialization.json.JsonPrimitive)?.content?.toDoubleOrNull() ?: return
        val lat = (arr.getOrNull(1) as? kotlinx.serialization.json.JsonPrimitive)?.content?.toDoubleOrNull() ?: return
        w = minOf(w, lon); e = maxOf(e, lon); s = minOf(s, lat); n = maxOf(n, lat)
      } else arr.forEach { walk(it) }
    }
    walk(coords)
    return if (w <= e && s <= n) listOf(w, s, e, n) else null
  }

  /** How many features of [specId] are drawn on screen right now (for tests). */
  fun renderedFeatureCount(specId: String): Int = onMain { renderedFeatureCountNow(specId) }

  private fun renderedFeatureCountNow(specId: String): Int {
    val m = map ?: return 0
    val spec = layers.firstOrNull { it.id == specId } ?: return 0
    val rect = RectF(0f, 0f, (view?.width ?: 0).toFloat(), (view?.height ?: 0).toFloat())
    val ids = if (vectorTiles[spec.id] != null) spec.tiledStyleLayerIds else spec.styleLayerIds
    return m.queryRenderedFeatures(rect, *ids.toTypedArray()).size
  }

  /** Where [position] is on screen, in pixels of the map view (for tests). */
  fun screenPointOf(position: LatLon): PointF? = onMain {
    map?.projection?.toScreenLocation(LatLng(position.lat, position.lon))
  }

  /** Run [block] on the main thread, now when already there, otherwise posted (no waiting). */
  private fun ifMain(block: () -> Unit) {
    val looper = android.os.Looper.getMainLooper()
    if (android.os.Looper.myLooper() === looper) block() else android.os.Handler(looper).post(block)
  }

  /** MapLibre insists on the main thread; tests call from their own. */
  private fun <T> onMain(block: () -> T): T {
    val looper = android.os.Looper.getMainLooper()
    if (android.os.Looper.myLooper() === looper) return block()
    val latch = java.util.concurrent.CountDownLatch(1)
    var result: Result<T>? = null
    android.os.Handler(looper).post {
      result = runCatching(block)
      latch.countDown()
    }
    latch.await()
    return result!!.getOrThrow()
  }

  companion object {
    const val EMPTY = """{"type":"FeatureCollection","features":[]}"""
    const val SKETCH_SOURCE = "gg-sketch"
    const val DEVICE_SOURCE = "gg-device"
    const val TRACE_SOURCE = "gg-trace"
    const val TRACE_CLOSE_SOURCE = "gg-trace-close"
    const val TRACE_TAP_SOURCE = "gg-trace-tap"

    /** The furthest the map zooms in (about 15 cm a pixel). */
    const val MAX_ZOOM = 20.0

    /** Going to a place or a feature does not stay zoomed in further than this. */
    const val FOCUS_MAX_ZOOM = 19.0

    /** [current] pulled into the range [atLeast] to [FOCUS_MAX_ZOOM]. */
    fun focusZoom(current: Double, atLeast: Double): Double = current.coerceIn(atLeast, FOCUS_MAX_ZOOM)
  }
}

/** Builders for the GeoJSON [MapController.setSketch] takes. */
object MapSketch {

  fun points(points: List<LatLon>): String = collection(points.map { point(it) })

  /** A line through [vertices], with a dot on each vertex. */
  fun line(vertices: List<LatLon>): String = collection(
    listOfNotNull(if (vertices.size >= 2) lineString(vertices) else null) + vertices.map { point(it) },
  )

  /** A polygon over [vertices] (closed for you), with a dot on each vertex. */
  fun polygon(vertices: List<LatLon>): String = collection(
    listOfNotNull(
      when {
        vertices.size >= 3 -> polygonFeature(vertices)
        vertices.size == 2 -> lineString(vertices)
        else -> null
      },
    ) + vertices.map { point(it) },
  )

  /**
   * A shape being edited: its outline, a dot on each vertex, and the
   * vertex at [selected] ringed so it can be told from the others.
   */
  fun editing(kind: GeometryKind, vertices: List<LatLon>, selected: Int?): String {
    val shape = when (kind) {
      GeometryKind.Point -> emptyList()
      GeometryKind.Line -> listOfNotNull(if (vertices.size >= 2) lineString(vertices) else null)
      GeometryKind.Polygon -> listOfNotNull(
        when {
          vertices.size >= 3 -> polygonFeature(vertices)
          vertices.size == 2 -> lineString(vertices)
          else -> null
        },
      )
    }
    return collection(shape + vertices.mapIndexed { i, v -> point(v, selected = i == selected) })
  }

  /** A buffer being placed: the circle's outline [ring] filled lightly, and one dot on its [center]. */
  fun circle(center: LatLon, ring: List<LatLon>): String =
    collection(listOfNotNull(if (ring.size >= 3) polygonFeature(ring) else null) + point(center))

  /**
   * A route being planned: a dotted straight line through the [stops], or, once the portal has drawn the road, that
   * [road] as a solid line; a dot on each stop, the one at [selected] ringed.
   */
  fun route(stops: List<LatLon>, road: List<LatLon>?, selected: Int?): String {
    val lineFeature = when {
      road != null && road.size >= 2 -> listOf(lineString(road, solid = true))
      stops.size >= 2 -> listOf(lineString(stops))
      else -> emptyList()
    }
    return collection(lineFeature + stops.mapIndexed { i, v -> point(v, selected = i == selected) })
  }

  private fun collection(features: List<kotlinx.serialization.json.JsonElement>): String =
    buildJsonObject {
      put("type", "FeatureCollection")
      put("features", JsonArray(features))
    }.toString()

  private fun position(p: LatLon): JsonArray = buildJsonArray { add(JsonPrimitive(p.lon)); add(JsonPrimitive(p.lat)) }

  private fun feature(geometry: kotlinx.serialization.json.JsonObject, selected: Boolean = false, solid: Boolean = false) = buildJsonObject {
    put("type", "Feature")
    put("properties", buildJsonObject { if (selected) put("selected", true); if (solid) put("solid", true) })
    put("geometry", geometry)
  }

  private fun point(p: LatLon, selected: Boolean = false) = feature(
    buildJsonObject { put("type", "Point"); put("coordinates", position(p)) },
    selected,
  )

  private fun lineString(v: List<LatLon>, solid: Boolean = false) = feature(
    buildJsonObject { put("type", "LineString"); put("coordinates", JsonArray(v.map(::position))) },
    solid = solid,
  )

  private fun polygonFeature(v: List<LatLon>): kotlinx.serialization.json.JsonObject {
    val ring = if (v.first() == v.last()) v else v + v.first()
    return feature(
      buildJsonObject {
        put("type", "Polygon")
        put("coordinates", JsonArray(listOf(JsonArray(ring.map(::position)))))
      },
    )
  }
}
