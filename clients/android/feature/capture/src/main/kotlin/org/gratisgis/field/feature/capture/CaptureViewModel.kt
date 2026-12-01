// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.gratisgis.field.core.location.FixAverager
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.core.location.LocationSource
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon

enum class CapturePhase { Idle, PickTemplate, Placing }

/** The running average of a point being placed at the GPS fix. */
data class Averaging(val counted: Int, val target: Int, val accuracyM: Double?, val rejected: Int = 0)

/** Why the last tap did nothing. */
enum class CaptureNotice { NoFix, NoCenter }

data class CaptureUiState(
  val phase: CapturePhase = CapturePhase.Idle,
  val templates: List<CaptureTemplate> = emptyList(),
  val template: CaptureTemplate? = null,
  val vertices: List<LatLon> = emptyList(),
  /** Whether "My location" on a point averages [AVERAGE_FIXES] fixes first. */
  val averageEnabled: Boolean = false,
  val averaging: Averaging? = null,
  val problems: List<GeometryProblem> = emptyList(),
  val notice: CaptureNotice? = null,
  val busy: Boolean = false,
) {
  /** What the map draws for what has been placed so far. */
  val sketch: String? get() = template?.let { Geometries.sketch(it.kind, vertices) }
}

/**
 * The placing flow (design 1d, 1e): pick a layer, put a point, or the
 * vertices of a line or polygon, at the reticle or at the GPS fix, then
 * hand the geometry on. Whether the geometry may be saved is the
 * engine's call ([PlacementEngine.validate]); this class only collects
 * vertices and asks.
 *
 * It knows nothing of the map: the screen passes the reticle position
 * in and draws [CaptureUiState.sketch] itself.
 */
class CaptureViewModel(
  private val location: LocationSource,
  private val engine: PlacementEngine,
) : ViewModel() {

  private val _state = MutableStateFlow(CaptureUiState())
  val state: StateFlow<CaptureUiState> = _state

  private val placedChannel = Channel<PlacedFeature>(Channel.BUFFERED)

  /** One event per finished placement. */
  val placed: Flow<PlacedFeature> = placedChannel.receiveAsFlow()

  private var averageJob: Job? = null

  /** The layers that can be added to on the collection on screen. */
  fun setTemplates(templates: List<CaptureTemplate>) {
    val current = _state.value.template
    if (current != null && templates.none { it.id == current.id }) {
      // The collection changed under a half-placed feature: start over.
      stopAveraging()
      _state.update { CaptureUiState(templates = templates, averageEnabled = it.averageEnabled) }
    } else {
      _state.update { it.copy(templates = templates) }
    }
  }

  /** The add button: straight to placing with one template, otherwise the picker. */
  fun start() {
    val templates = _state.value.templates
    when {
      templates.isEmpty() -> Unit
      templates.size == 1 -> choose(templates.first())
      else -> _state.update { it.copy(phase = CapturePhase.PickTemplate) }
    }
  }

  fun choose(template: CaptureTemplate) {
    stopAveraging()
    _state.update {
      it.copy(
        phase = CapturePhase.Placing,
        template = template,
        vertices = emptyList(),
        averaging = null,
        problems = emptyList(),
        notice = null,
      )
    }
  }

  fun cancel() {
    stopAveraging()
    _state.update { CaptureUiState(templates = it.templates, averageEnabled = it.averageEnabled) }
  }

  fun setAverageEnabled(on: Boolean) = _state.update { it.copy(averageEnabled = on) }

  /** Drop the last vertex (or stop an average in progress). */
  fun undo() {
    if (_state.value.averaging != null) {
      stopAveraging()
      return
    }
    _state.update { it.copy(vertices = it.vertices.dropLast(1), problems = emptyList(), notice = null) }
  }

  /**
   * The reticle commit. A point is placed and finished; a line or
   * polygon gets a vertex.
   */
  fun placeAtReticle(center: LatLon?) {
    val s = _state.value
    val t = s.template ?: return
    if (center == null) {
      _state.update { it.copy(notice = CaptureNotice.NoCenter) }
      return
    }
    addVertex(center)
    if (t.kind == GeometryKind.Point) finish()
  }

  /** The GPS commit. With averaging on, a point first collects fixes. */
  fun placeAtFix() {
    val s = _state.value
    val t = s.template ?: return
    val fix = freshFix()
    if (fix == null) {
      _state.update { it.copy(notice = CaptureNotice.NoFix) }
      return
    }
    if (t.kind == GeometryKind.Point && s.averageEnabled) {
      startAveraging()
      return
    }
    addVertex(LatLon(fix.lat, fix.lon))
    if (t.kind == GeometryKind.Point) finish(fix)
  }

  /** Take the average as it stands, before the target count is reached. Nothing to take until one fix has counted. */
  fun acceptAverage() {
    if (averageResult == null) return
    commitAverage()
  }

  /** The average's rejection limit in metres, for the "skipped" line. */
  val rejectLimitM: Double get() = FixAverager.DEFAULT_REJECT_OVER_M

  /** Check the geometry with the engine and, when it passes, hand it on. */
  fun finish(fix: GpsFix? = freshFix()) {
    val s = _state.value
    val t = s.template ?: return
    if (s.busy) return
    val geometry = Geometries.toGeoJson(t.kind, s.vertices) ?: return
    _state.update { it.copy(busy = true, problems = emptyList(), notice = null) }
    viewModelScope.launch {
      try {
        val problems = engine.validate(geometry, t.kind)
        if (problems.isNotEmpty()) {
          _state.update { it.copy(busy = false, problems = problems) }
        } else {
          placedChannel.send(PlacedFeature(t, geometry, fix))
          stopAveraging()
          _state.update { CaptureUiState(templates = it.templates, averageEnabled = it.averageEnabled) }
        }
      } catch (e: Throwable) {
        _state.update { it.copy(busy = false, problems = listOf(GeometryProblem("engine-error"))) }
      }
    }
  }

  private fun addVertex(p: LatLon) {
    if (_state.value.busy) return
    _state.update {
      val kind = it.template?.kind
      val next = if (kind == GeometryKind.Point) listOf(p) else it.vertices + p
      it.copy(vertices = next, problems = emptyList(), notice = null)
    }
  }

  private fun freshFix(): GpsFix? {
    val st = location.state.value
    val fix = st.fix ?: return null
    return if (st.permissionGranted && !GpsBanners.isStale(fix, location.nowElapsedMs())) fix else null
  }

  private fun startAveraging() {
    stopAveraging()
    val averager = FixAverager()
    _state.update { it.copy(averaging = Averaging(0, averager.target, null, 0), problems = emptyList(), notice = null) }
    averageJob = viewModelScope.launch {
      location.state.collect { st ->
        val fix = st.fix ?: return@collect
        if (GpsBanners.isStale(fix, location.nowElapsedMs())) return@collect
        averager.add(fix)
        _state.update { it.copy(averaging = Averaging(averager.size, averager.target, averager.accuracyM, averager.rejected)) }
        if (averager.complete) {
          averageResult = averager.result()
          commitAverage()
        } else {
          averageResult = averager.result()
        }
      }
    }
  }

  private var averageResult: GpsFix? = null

  private fun commitAverage() {
    val result = averageResult ?: return
    stopAveraging()
    addVertex(LatLon(result.lat, result.lon))
    finish(result)
  }

  private fun stopAveraging() {
    averageJob?.cancel()
    averageJob = null
    averageResult = null
    _state.update { if (it.averaging != null) it.copy(averaging = null) else it }
  }

  override fun onCleared() {
    averageJob?.cancel()
    super.onCleared()
  }

  companion object {
    const val AVERAGE_FIXES = FixAverager.DEFAULT_TARGET
  }
}
