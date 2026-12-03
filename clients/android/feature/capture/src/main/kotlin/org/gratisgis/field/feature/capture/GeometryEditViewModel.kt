// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.core.location.LocationSource
import org.gratisgis.field.feature.map.LatLon

data class GeometryEditUiState(
  val edit: VertexEdit? = null,
  val problems: List<GeometryProblem> = emptyList(),
  val notice: CaptureNotice? = null,
  val busy: Boolean = false,
)

/** What the move produced: the new geometry, and the fix when the vertex was put at one. */
data class MovedGeometry(val geometry: JsonObject, val fix: GpsFix?)

/**
 * Moving a vertex of an existing feature (design `1h`, Edit): pick the
 * vertex nearest the crosshair, pan, and put it down at the crosshair or
 * at the GPS fix. Whether the result may be saved is the engine's call
 * ([PlacementEngine.validate]); this class only holds the vertices.
 */
class GeometryEditViewModel(
  private val location: LocationSource,
  private val engine: PlacementEngine,
) : ViewModel() {

  private val _state = MutableStateFlow(GeometryEditUiState())
  val state: StateFlow<GeometryEditUiState> = _state

  private val doneChannel = Channel<MovedGeometry>(Channel.BUFFERED)

  /** One event per finished move. */
  val done: Flow<MovedGeometry> = doneChannel.receiveAsFlow()

  private var lastFix: GpsFix? = null

  /** Begin on [edit]; null (a shape that cannot be edited here) clears. */
  fun start(edit: VertexEdit?) {
    lastFix = null
    _state.value = GeometryEditUiState(edit = edit)
  }

  fun cancel() {
    lastFix = null
    _state.value = GeometryEditUiState()
  }

  /** Pick the vertex nearest the crosshair. */
  fun pick(center: LatLon?) {
    val e = _state.value.edit ?: return
    if (center == null) {
      _state.update { it.copy(notice = CaptureNotice.NoCenter) }
      return
    }
    _state.update { it.copy(edit = e.select(e.nearestTo(center)), problems = emptyList(), notice = null) }
  }

  /** Put the picked vertex down at the crosshair. */
  fun moveToCenter(center: LatLon?) {
    if (center == null) {
      _state.update { it.copy(notice = CaptureNotice.NoCenter) }
      return
    }
    lastFix = null
    move(center)
  }

  /** Put the picked vertex down at the GPS fix, when there is a fresh one. */
  fun moveToFix() {
    val st = location.state.value
    val fix = st.fix
    if (fix == null || !st.permissionGranted || GpsBanners.isStale(fix, location.nowElapsedMs())) {
      _state.update { it.copy(notice = CaptureNotice.NoFix) }
      return
    }
    lastFix = fix
    move(LatLon(fix.lat, fix.lon))
  }

  fun startOver() {
    lastFix = null
    _state.update { it.copy(edit = it.edit?.reset(), problems = emptyList(), notice = null) }
  }

  private fun move(to: LatLon) {
    _state.update { s ->
      val e = s.edit ?: return@update s
      if (e.selected == null) s.copy(notice = CaptureNotice.NoCenter) else s.copy(edit = e.moveSelectedTo(to), problems = emptyList(), notice = null)
    }
  }

  /** Check the geometry with the engine and, when it passes, hand it on. */
  fun finish() {
    val s = _state.value
    val e = s.edit ?: return
    if (s.busy) return
    val geometry = e.toGeoJson() ?: return
    _state.update { it.copy(busy = true, problems = emptyList(), notice = null) }
    viewModelScope.launch {
      try {
        val problems = engine.validate(geometry, e.kind)
        if (problems.isNotEmpty()) {
          _state.update { it.copy(busy = false, problems = problems) }
        } else {
          doneChannel.send(MovedGeometry(geometry, lastFix))
          lastFix = null
          _state.value = GeometryEditUiState()
        }
      } catch (t: Throwable) {
        _state.update { it.copy(busy = false, problems = listOf(GeometryProblem("engine-error"))) }
      }
    }
  }
}
