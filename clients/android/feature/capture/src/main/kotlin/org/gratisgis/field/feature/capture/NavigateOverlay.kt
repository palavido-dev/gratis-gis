// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import android.content.Context
import android.hardware.GeomagneticField
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.view.Surface as ViewSurface
import android.view.WindowManager
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.Canvas
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.location.LocationSource
import org.gratisgis.field.feature.map.LatLon
import kotlinx.serialization.json.JsonObject

/**
 * Walk to a feature: the straight-line distance, an arrow that points toward it relative to the
 * way the person is heading, and the fix accuracy beside the distance. Not routing. The compass
 * steers the arrow while standing, the GPS course once walking; a calibration note appears when the
 * compass swings. Sits at the top of the map, clear of the bottom sheets. The screen stays awake
 * through the app's own keep-screen-on setting.
 */
@Composable
fun NavigateOverlay(
  location: LocationSource,
  geometry: JsonObject?,
  title: String,
  onClose: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val loc by location.state.collectAsStateWithLifecycle()
  DisposableEffect(location) {
    val fast = location.requestFastUpdates()
    onDispose { fast.close() }
  }
  // The age of a fix is read against a clock that ticks, so a signal that drops shows within a second or two.
  var nowMs by remember { mutableStateOf(location.nowElapsedMs()) }
  androidx.compose.runtime.LaunchedEffect(location) {
    while (true) {
      nowMs = location.nowElapsedMs()
      kotlinx.coroutines.delay(1_000)
    }
  }
  val heldFix = loc.fix?.takeIf { loc.permissionGranted }
  val fix = Navigation.liveFix(heldFix, nowMs)
  val stale = heldFix != null && fix == null
  val here = fix?.let { LatLon(it.lat, it.lon) }
  val compass = rememberCompass(here)
  val samples = remember { ArrayList<Double>() }
  var unsteady by remember { mutableStateOf(false) }
  androidx.compose.runtime.LaunchedEffect(compass) {
    if (compass == null) return@LaunchedEffect
    samples += compass
    if (samples.size > 20) samples.removeAt(0)
    unsteady = Navigation.compassUnsteady(samples)
  }

  val target = here?.let { Navigation.target(geometry, it) }
  val distance = if (here != null && target != null) Navigation.distanceMetres(here, target) else null
  val bearing = if (here != null && target != null && distance != null && distance > 0.5) Navigation.bearingDegrees(here, target) else null
  val heading = Navigation.chooseHeading(fix?.speedMps, fix?.headingDeg, compass)
  val arrived = distance != null && distance <= Navigation.arrivalRadiusMetres(fix?.accuracyM)
  val turn = if (bearing != null && heading.degrees != null) Navigation.signedTurn(heading.degrees, bearing) else null
  val accuracy = fix?.accuracyM
  val roughGps = accuracy != null && distance != null && accuracy > maxOf(10.0, distance / 2)

  val distanceText = when {
    stale -> stringResource(R.string.navigate_stale)
    here == null -> stringResource(R.string.navigate_waiting)
    arrived -> stringResource(R.string.navigate_arrived)
    else -> Measure.formatLength(distance ?: 0.0)
  }
  val headingTo = stringResource(R.string.navigate_heading_to, title)

  Surface(
    modifier = modifier.fillMaxWidth().padding(Spacing.s12).testTag("navigate.panel"),
    shape = MaterialTheme.shapes.large,
    color = MaterialTheme.colorScheme.surface,
    tonalElevation = 3.dp,
    shadowElevation = 6.dp,
  ) {
    Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s12)) {
        // The arrow is decoration: the distance text carries the meaning for a screen reader.
        val tint = MaterialTheme.colorScheme.primary
        Canvas(Modifier.size(72.dp).clearAndSetSemantics {}.testTag("navigate.arrow")) {
          val w = size.width
          val path = Path().apply {
            moveTo(w / 2, w * 0.08f)
            lineTo(w * 0.82f, w * 0.88f)
            lineTo(w / 2, w * 0.70f)
            lineTo(w * 0.18f, w * 0.88f)
            close()
          }
          if (arrived) {
            drawCircle(tint, radius = w * 0.3f)
          } else {
            rotate((turn ?: 0.0).toFloat()) { drawPath(path, tint.copy(alpha = if (turn == null) 0.3f else 1f)) }
          }
        }
        Column(Modifier.weight(1f)) {
          Text(headingTo, style = MaterialTheme.typography.labelLarge, color = Contour.colors.muted, maxLines = 1)
          Text(
            distanceText,
            style = MaterialTheme.typography.headlineMedium,
            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }.testTag("navigate.distance"),
          )
          if (here != null && accuracy != null) {
            Text(
              stringResource(R.string.navigate_accuracy, Measure.formatLength(accuracy)),
              style = MaterialTheme.typography.bodySmall,
              color = Contour.colors.muted,
              modifier = Modifier.testTag("navigate.accuracy"),
            )
          }
        }
        TextButton(onClick = onClose, modifier = Modifier.heightIn(min = 48.dp).testTag("navigate.stop")) {
          Text(stringResource(R.string.navigate_stop))
        }
      }
      if (here != null && !arrived) {
        when {
          heading.source == Navigation.HeadingSource.None -> Note(stringResource(R.string.navigate_no_compass), "navigate.note.no_compass")
          else -> Text(
            stringResource(if (heading.source == Navigation.HeadingSource.Course) R.string.navigate_using_course else R.string.navigate_using_compass),
            style = MaterialTheme.typography.bodySmall,
            color = Contour.colors.muted,
          )
        }
        if (unsteady) Note(stringResource(R.string.navigate_calibrate), "navigate.note.calibrate", warn = true)
        if (roughGps) Note(stringResource(R.string.navigate_gps_rough), "navigate.note.rough", warn = true)
      }
    }
  }
}

@Composable
private fun Note(text: String, tag: String, warn: Boolean = false) {
  Text(
    text,
    style = MaterialTheme.typography.bodySmall,
    color = if (warn) Contour.colors.warn else Contour.colors.muted,
    modifier = Modifier.testTag(tag),
  )
}

/**
 * The phone's compass as degrees clockwise from true north, or null with no sensor. Reads the
 * rotation vector, corrects for the screen's rotation, and adds the magnetic declination for [at].
 */
@Composable
private fun rememberCompass(at: LatLon?): Double? {
  val context = LocalContext.current
  var degrees by remember { mutableStateOf<Double?>(null) }
  var declination by remember { mutableStateOf(0f) }
  val atLat = at?.lat
  val atLon = at?.lon
  androidx.compose.runtime.LaunchedEffect(atLat?.let { Math.round(it * 10) }, atLon?.let { Math.round(it * 10) }) {
    if (atLat != null && atLon != null) {
      declination = GeomagneticField(atLat.toFloat(), atLon.toFloat(), 0f, System.currentTimeMillis()).declination
    }
  }
  val declinationNow by androidx.compose.runtime.rememberUpdatedState(declination)
  // Listen only while the screen is in front: the rotation vector wakes the accelerometer, gyro
  // and magnetometer, which must not keep running after the app is switched away or the phone locks.
  val lifecycleOwner = androidx.lifecycle.compose.LocalLifecycleOwner.current
  DisposableEffect(context, lifecycleOwner) {
    val sm = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager
    val sensor = sm?.getDefaultSensor(Sensor.TYPE_ROTATION_VECTOR)
    if (sm == null || sensor == null) return@DisposableEffect onDispose {}
    val matrix = FloatArray(9)
    val remapped = FloatArray(9)
    val orientation = FloatArray(3)
    var lastMs = 0L
    val listener = object : SensorEventListener {
      override fun onSensorChanged(event: SensorEvent) {
        val now = System.currentTimeMillis()
        if (now - lastMs < 100) return
        lastMs = now
        SensorManager.getRotationMatrixFromVector(matrix, event.values)
        @Suppress("DEPRECATION")
        val rotation = (context.getSystemService(Context.WINDOW_SERVICE) as WindowManager).defaultDisplay.rotation
        val (x, y) = when (rotation) {
          ViewSurface.ROTATION_90 -> SensorManager.AXIS_Y to SensorManager.AXIS_MINUS_X
          ViewSurface.ROTATION_180 -> SensorManager.AXIS_MINUS_X to SensorManager.AXIS_MINUS_Y
          ViewSurface.ROTATION_270 -> SensorManager.AXIS_MINUS_Y to SensorManager.AXIS_X
          else -> SensorManager.AXIS_X to SensorManager.AXIS_Y
        }
        SensorManager.remapCoordinateSystem(matrix, x, y, remapped)
        SensorManager.getOrientation(remapped, orientation)
        degrees = Navigation.normalize(Math.toDegrees(orientation[0].toDouble()) + declinationNow)
      }

      override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
    }
    var registered = false
    fun start() {
      if (!registered) registered = sm.registerListener(listener, sensor, SensorManager.SENSOR_DELAY_UI)
    }
    fun stop() {
      if (registered) {
        sm.unregisterListener(listener)
        registered = false
      }
    }
    val observer = androidx.lifecycle.LifecycleEventObserver { _, event ->
      when (event) {
        androidx.lifecycle.Lifecycle.Event.ON_RESUME -> start()
        androidx.lifecycle.Lifecycle.Event.ON_PAUSE -> stop()
        else -> Unit
      }
    }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose {
      lifecycleOwner.lifecycle.removeObserver(observer)
      stop()
    }
  }
  return degrees
}
