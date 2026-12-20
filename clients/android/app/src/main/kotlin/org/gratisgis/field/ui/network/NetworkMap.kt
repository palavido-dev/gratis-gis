// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import org.maplibre.android.MapLibre
import org.maplibre.android.camera.CameraUpdateFactory
import org.maplibre.android.geometry.LatLng
import org.maplibre.android.geometry.LatLngBounds
import org.maplibre.android.maps.MapLibreMap
import org.maplibre.android.maps.MapView
import org.maplibre.android.maps.Style
import org.maplibre.android.style.layers.CircleLayer
import org.maplibre.android.style.layers.LineLayer
import org.maplibre.android.style.layers.Property
import org.maplibre.android.style.layers.PropertyFactory
import org.maplibre.android.style.sources.GeoJsonSource

/** A request to bring one spot into view. A new [serial] asks again for the same spot. */
data class MapFocus(val lat: Double, val lon: Double, val serial: Int)

private const val EMPTY = "{\"type\":\"FeatureCollection\",\"features\":[]}"
private const val BLANK_STYLE = "{\"version\":8,\"sources\":{},\"layers\":[{\"id\":\"bg\",\"type\":\"background\",\"paint\":{\"background-color\":\"#f3f4f1\"}}]}"
private const val PIPES = "net-pipes"
private const val VALVES = "net-valves"
private const val HIGHLIGHT = "net-highlight"
private const val CLOSE = "net-close"
private const val TAP = "net-tap"

/** A tap finds a pipe within this many screen pixels, but never closer than the default 15 m. */
private const val REACH_PX = 40.0
private const val MIN_REACH_M = 15.0
private const val MAX_REACH_M = 250.0

/**
 * The network on a plain background: pipes as lines, valves as dots, the answer of a trace on top in a
 * heavier colour and the valves to close in red. A tap anywhere calls [onTap]. There is no basemap on
 * purpose: the network works the same with no connection.
 */
@Composable
fun NetworkMap(
  geometry: NetworkGeometry,
  highlightJson: String?,
  closeJson: String?,
  focus: MapFocus?,
  tap: Pair<Double, Double>?,
  onTap: (lat: Double, lon: Double, reachMetres: Double) -> Unit,
  modifier: Modifier = Modifier,
) {
  val context = LocalContext.current
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  val mapView = remember {
    MapLibre.getInstance(context.applicationContext)
    MapView(context)
  }
  var map by remember { mutableStateOf<MapLibreMap?>(null) }
  var style by remember { mutableStateOf<Style?>(null) }
  val onTapNow by rememberUpdatedState(onTap)
  var tapListener by remember { mutableStateOf<Pair<MapLibreMap, MapLibreMap.OnMapClickListener>?>(null) }

  DisposableEffect(lifecycle, mapView) {
    val observer = LifecycleEventObserver { _, event ->
      when (event) {
        Lifecycle.Event.ON_CREATE -> mapView.onCreate(null)
        Lifecycle.Event.ON_START -> mapView.onStart()
        Lifecycle.Event.ON_RESUME -> mapView.onResume()
        Lifecycle.Event.ON_PAUSE -> mapView.onPause()
        Lifecycle.Event.ON_STOP -> mapView.onStop()
        Lifecycle.Event.ON_DESTROY -> mapView.onDestroy()
        else -> Unit
      }
    }
    lifecycle.addObserver(observer)
    onDispose {
      lifecycle.removeObserver(observer)
      mapView.onPause()
      mapView.onStop()
      mapView.onDestroy()
    }
  }

  DisposableEffect(mapView, geometry) {
    mapView.getMapAsync { m ->
      m.uiSettings.isCompassEnabled = false
      val tap = MapLibreMap.OnMapClickListener { latLng ->
        val perPx = m.projection.getMetersPerPixelAtLatitude(latLng.latitude)
        onTapNow(latLng.latitude, latLng.longitude, (perPx * REACH_PX).coerceIn(MIN_REACH_M, MAX_REACH_M))
        true
      }
      m.addOnMapClickListener(tap)
      tapListener = m to tap
      m.setStyle(Style.Builder().fromJson(BLANK_STYLE)) { s ->
        s.addSource(GeoJsonSource(PIPES, geometry.pipes))
        s.addSource(GeoJsonSource(VALVES, geometry.valves))
        s.addSource(GeoJsonSource(HIGHLIGHT, EMPTY))
        s.addSource(GeoJsonSource(CLOSE, EMPTY))
        s.addSource(GeoJsonSource(TAP, EMPTY))
        s.addLayer(
          LineLayer("$PIPES-line", PIPES).withProperties(
            PropertyFactory.lineColor("#5b7fa8"),
            PropertyFactory.lineWidth(1.6f),
            PropertyFactory.lineCap(Property.LINE_CAP_ROUND),
          ),
        )
        s.addLayer(
          LineLayer("$HIGHLIGHT-line", HIGHLIGHT).withProperties(
            PropertyFactory.lineColor("#f08a00"),
            PropertyFactory.lineWidth(5f),
            PropertyFactory.lineCap(Property.LINE_CAP_ROUND),
            PropertyFactory.lineJoin(Property.LINE_JOIN_ROUND),
          ),
        )
        s.addLayer(
          CircleLayer("$VALVES-dot", VALVES).withProperties(
            PropertyFactory.circleRadius(3.5f),
            PropertyFactory.circleColor("#2b3a4a"),
            PropertyFactory.circleStrokeColor("#ffffff"),
            PropertyFactory.circleStrokeWidth(1f),
          ).also { it.setMinZoom(13f) },
        )
        s.addLayer(
          CircleLayer("$CLOSE-dot", CLOSE).withProperties(
            PropertyFactory.circleRadius(9f),
            PropertyFactory.circleColor("#d62828"),
            PropertyFactory.circleStrokeColor("#ffffff"),
            PropertyFactory.circleStrokeWidth(2.5f),
          ),
        )
        s.addLayer(
          CircleLayer("$TAP-ring", TAP).withProperties(
            PropertyFactory.circleRadius(11f),
            PropertyFactory.circleColor("#00000000"),
            PropertyFactory.circleStrokeColor("#1f1f1f"),
            PropertyFactory.circleStrokeWidth(3f),
          ),
        )
        geometry.bounds?.let { b -> fit(m, b) }
        style = s
      }
      map = m
    }
    onDispose {
      tapListener?.let { (m, l) -> m.removeOnMapClickListener(l) }
      tapListener = null
      style = null
      map = null
    }
  }

  LaunchedEffect(style, highlightJson) {
    (style?.getSource(HIGHLIGHT) as? GeoJsonSource)?.setGeoJson(highlightJson ?: EMPTY)
  }
  LaunchedEffect(style, closeJson) {
    (style?.getSource(CLOSE) as? GeoJsonSource)?.setGeoJson(closeJson ?: EMPTY)
  }
  LaunchedEffect(style, tap) {
    val json = tap?.let { "{\"type\":\"Feature\",\"geometry\":{\"type\":\"Point\",\"coordinates\":[${it.second},${it.first}]},\"properties\":{}}" }
    (style?.getSource(TAP) as? GeoJsonSource)?.setGeoJson(json ?: EMPTY)
  }
  LaunchedEffect(map, focus) {
    val f = focus ?: return@LaunchedEffect
    map?.animateCamera(CameraUpdateFactory.newLatLngZoom(LatLng(f.lat, f.lon), 18.0))
  }

  AndroidView(factory = { mapView }, modifier = modifier.fillMaxSize())
}

private fun fit(m: MapLibreMap, b: DoubleArray) {
  val spanned = (b[2] - b[0]) > 1e-5 || (b[3] - b[1]) > 1e-5
  if (!spanned) {
    m.moveCamera(CameraUpdateFactory.newLatLngZoom(LatLng((b[1] + b[3]) / 2, (b[0] + b[2]) / 2), 17.0))
    return
  }
  val bounds = LatLngBounds.Builder().include(LatLng(b[1], b[0])).include(LatLng(b[3], b[2])).build()
  m.moveCamera(CameraUpdateFactory.newLatLngBounds(bounds, 48, 48, 48, 48))
}
