// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import org.gratisgis.field.core.location.FixAverager
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.core.location.LocationSource
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon

/** Streaming capture of a line or polygon: vertices drop as you walk. Paused keeps the line and still takes hand-placed vertices. */
enum class StreamMode { Off, Running, Paused }

/** The point's GPS fix is looser than the requirement (or there is none): ask before capturing it. */
data class AccuracyWarning(val fix: GpsFix, val requiredM: Double)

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
  /** Parallel to [vertices]: the monotonic time a vertex was streamed at, null when it was placed by hand. */
  val vertexAt: List<Long?> = emptyList(),
  val stream: StreamMode = StreamMode.Off,
  /** Fixes skipped for being looser than the accuracy limit, since streaming started. */
  val streamSkipped: Int = 0,
  /** False when the keep-alive could not start: streaming will stop when the screen locks. */
  val streamKeptAlive: Boolean = true,
  val streamPolicy: StreamPolicy = StreamPolicy(),
  /** Set while a point placed at a too-loose fix waits for "Wait for a better fix" or "Capture anyway". */
  val accuracyWarning: AccuracyWarning? = null,
  /** A point placed at the GPS fix waits here for Save or a nudge, when the collection asks to confirm it. */
  val confirming: Boolean = false,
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
  private val keepAlive: StreamKeepAlive = StreamKeepAlive.None,
  /** Where the line or polygon being drawn is kept, so a kill does not lose it. */
  private val checkpoints: PlacementCheckpoints = PlacementCheckpoints.None,
  /** Where the streaming spacing is kept on this device. */
  private val spacingStore: StreamSpacingStore = StreamSpacingStore.None,
) : ViewModel() {

  private val savedSpacing = spacingStore.load()

  private val _state = MutableStateFlow(
    CaptureUiState(
      streamPolicy = savedSpacing?.let { StreamPolicy(distanceM = it.distanceM, intervalMs = it.intervalMs) } ?: StreamPolicy(),
    ),
  )

  /** Metres or feet for the spacing chips: null follows the phone's region. */
  private val _streamFeet = MutableStateFlow(savedSpacing?.feet)
  val streamFeet: StateFlow<Boolean?> = _streamFeet
  val state: StateFlow<CaptureUiState> = _state

  private val placedChannel = Channel<PlacedFeature>(Channel.BUFFERED)

  /** One event per finished placement. */
  val placed: Flow<PlacedFeature> = placedChannel.receiveAsFlow()

  private var averageJob: Job? = null

  /** The collection owner's "confirm location after capture". */
  @Volatile private var confirmLocation = false

  /** The fix the point being confirmed was placed at, until it is nudged by hand. */
  private var confirmFix: GpsFix? = null

  fun setConfirmLocation(on: Boolean) {
    confirmLocation = on
  }

  private val _resumable = MutableStateFlow<PlacementCheckpoint?>(null)

  /** An unfinished line or polygon an earlier run left behind: offered once, then resumed or discarded. */
  val resumable: StateFlow<PlacementCheckpoint?> = _resumable

  /** Look for a shape left behind. Call once the signed-in account is known. */
  fun loadResumable(openFormFor: String? = null, draftExists: suspend (String) -> Boolean = { false }) {
    viewModelScope.launch {
      if (_state.value.phase != CapturePhase.Idle) return@launch
      val cp = runCatching { checkpoints.load() }.getOrNull()
      // A finished shape whose form already wrote its draft is in the drafts list: nothing to offer.
      val placedId = cp?.placedId
      if (placedId != null && placedId == openFormFor) {
        // Its form is reopening right now (the app was killed with it open): not an offer. The file stays
        // until that form has written its draft, and [placementHandedOn] then clears it.
        handedOnId = placedId
        _resumable.value = null
      } else if (placedId != null && runCatching { draftExists(placedId) }.getOrDefault(false)) {
        checkpointLock.withLock { runCatching { checkpoints.save(null) } }
        _resumable.value = null
      } else {
        _resumable.value = cp
      }
    }
  }

  /** The id of the shape just handed to the form, until its draft is written. */
  @Volatile private var handedOnId: String? = null

  /** The form for [id] has written its draft: the saved shape has done its job. */
  fun placementHandedOn(id: String) {
    if (handedOnId != id) return
    handedOnId = null
    syncCheckpoint()
  }

  private val _openCollection = MutableStateFlow<String?>(null)

  /**
   * The collection the screen should switch to so a saved shape can carry on: set when the person
   * taps Resume while another collection is shown, and cleared once its layers have arrived.
   */
  val openCollection: StateFlow<String?> = _openCollection

  /** Carry on with the saved shape: back in placing, every vertex kept, streaming paused. */
  fun resume() {
    val cp = _resumable.value ?: return
    val template = CaptureTemplate.resolve(_state.value.templates, cp.templateId, cp.classValue)
    if (template != null) {
      begin(cp, template)
      return
    }
    // Another collection is on screen: open the shape's own, and carry on when its layers are in.
    val wanted = cp.collectionId ?: return
    if (wanted == collectionId) {
      // Already there, and its layer is not among those that take a feature.
      _layerGone.value = true
      return
    }
    _openCollection.value = wanted
    viewModelScope.launch {
      // If that collection never comes (gone, or the person went elsewhere), the offer returns.
      delay(OPEN_WAIT_MS)
      if (_openCollection.value == wanted) _openCollection.value = null
    }
  }

  private val _layerGone = MutableStateFlow(false)

  /** The saved shape's collection is open but its layer does not take new features (now): the person decides. */
  val layerGone: StateFlow<Boolean> = _layerGone

  private fun begin(cp: PlacementCheckpoint, template: CaptureTemplate) {
    _resumable.value = null
    _openCollection.value = null
    _layerGone.value = false
    stopAveraging()
    stopStreamJob()
    _state.update {
      it.copy(
        phase = CapturePhase.Placing,
        template = template,
        vertices = cp.vertices,
        // Treated as hand placed: a resumed shape is never thinned.
        vertexAt = cp.vertices.map { null },
        stream = if (cp.streamed) StreamMode.Paused else StreamMode.Off,
        streamSkipped = 0,
        averaging = null,
        problems = emptyList(),
        notice = null,
      )
    }
  }

  /** Throw the saved shape away. */
  fun discardResumable() {
    _resumable.value = null
    _openCollection.value = null
    _layerGone.value = false
    syncCheckpoint()
  }

  private val checkpointLock = kotlinx.coroutines.sync.Mutex()
  private var streamedSinceSave = 0

  /**
   * Make the saved shape match the state now: the vertices of a line or polygon being placed, or nothing.
   * Always the latest state, so writes that overtake each other cannot bring back a shape that was finished.
   */
  private fun syncCheckpoint() {
    viewModelScope.launch {
      checkpointLock.withLock {
        // A finished shape stays saved until its form has written the draft; and while an offer is still
        // open (possibly for a layer not on this screen) the saved shape is not touched at all.
        if (handedOnId != null || _resumable.value != null) return@withLock
        val s = _state.value
        val t = s.template
        val keep = s.phase == CapturePhase.Placing && t != null && t.kind != GeometryKind.Point && s.vertices.isNotEmpty()
        runCatching {
          checkpoints.save(if (keep) PlacementCheckpoint(t!!.id, s.vertices, s.stream != StreamMode.Off, null, collectionId, collectionName, t.preset?.value) else null)
        }
        streamedSinceSave = 0
      }
    }
  }

  /** The collection on screen, which a new shape is saved under. */
  @Volatile private var collectionId: String? = null
  @Volatile private var collectionName: String? = null

  /** The layers that can be added to on the collection on screen. */
  fun setTemplates(templates: List<CaptureTemplate>, collection: String? = null, name: String? = null) {
    collectionId = collection
    collectionName = name
    val current = _state.value.template
    if (current != null && templates.none { it.id == current.id }) {
      // The collection changed under a half-placed feature: start over.
      stopAveraging()
      stopStreamJob()
      _state.update { CaptureUiState(templates = templates, averageEnabled = it.averageEnabled, streamPolicy = it.streamPolicy) }
      syncCheckpoint()
    } else {
      _state.update { it.copy(templates = templates) }
    }
    // The collection a Resume asked for has arrived.
    val wanted = _openCollection.value
    val cp = _resumable.value
    if (_layerGone.value && cp != null && collection == cp.collectionId && templates.any { it.id == cp.templateId }) _layerGone.value = false
    if (wanted != null && cp != null && collection == wanted) {
      val template = CaptureTemplate.resolve(templates, cp.templateId, cp.classValue)
      if (template != null) {
        begin(cp, template)
      } else if (templates.isNotEmpty()) {
        // Its layer is not in this list. For a live collection a fresh list can follow, so nothing is deleted:
        // the offer stays and says so, and the person decides (Resume tries again, Discard lets it go).
        _openCollection.value = null
        _layerGone.value = true
      }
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
    stopStreamJob()
    _state.update {
      it.copy(
        phase = CapturePhase.Placing,
        template = template,
        vertices = emptyList(),
        vertexAt = emptyList(),
        stream = StreamMode.Off,
        streamSkipped = 0,
        averaging = null,
        problems = emptyList(),
        notice = null,
      )
    }
    // A new shape means the last one reached its form long ago.
    handedOnId = null
    // An unanswered offer (possibly for a layer on another collection) is left alone: starting something
    // else here must never throw an earlier shape away. Nothing is saved for this one until it is answered.
    syncCheckpoint()
  }

  fun cancel() {
    stopAveraging()
    stopStreamJob()
    _state.update { CaptureUiState(templates = it.templates, averageEnabled = it.averageEnabled, streamPolicy = it.streamPolicy) }
    syncCheckpoint()
  }

  fun setAverageEnabled(on: Boolean) = _state.update { it.copy(averageEnabled = on) }

  /** Drop the last vertex (or stop an average in progress). */
  fun undo() {
    if (_state.value.averaging != null) {
      stopAveraging()
      return
    }
    _state.update {
      it.copy(vertices = it.vertices.dropLast(1), vertexAt = it.vertexAt.dropLast(1), problems = emptyList(), notice = null)
    }
    syncCheckpoint()
  }

  /**
   * The reticle commit. A point is placed and finished; a line or
   * polygon gets a vertex.
   */
  fun placeAtReticle(center: LatLon?) {
    val s = _state.value
    val t = s.template ?: return
    if (s.confirming) return
    if (center == null) {
      _state.update { it.copy(notice = CaptureNotice.NoCenter) }
      return
    }
    addVertex(center)
    // Placed by hand: the live fix is not this point's position, so it is never judged or flagged.
    if (t.kind == GeometryKind.Point) finish(fix = null)
  }

  /** The GPS commit. With averaging on, a point first collects fixes. */
  fun placeAtFix() {
    val s = _state.value
    val t = s.template ?: return
    if (s.confirming) return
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

  /**
   * Take the average as it stands, before the target count is reached. With no fix counted yet (every one was
   * worse than the limit) it takes the current fix instead, and the accuracy check below still asks about it.
   */
  fun acceptAverage() {
    if (averageResult == null) {
      val fix = freshFix()
      if (fix == null) {
        _state.update { it.copy(notice = CaptureNotice.NoFix) }
        return
      }
      averageResult = fix
    }
    commitAverage()
  }

  /** Fixes worse than this are left out of an average: the collection's requirement, else [AVERAGE_FALLBACK_REJECT_M]. */
  var rejectLimitM: Double = AVERAGE_FALLBACK_REJECT_M
    private set

  /** Check the geometry with the engine and, when it passes, hand it on. */
  fun finish(fix: GpsFix? = freshFix(), skipAccuracyGate: Boolean = false) {
    val s = _state.value
    val t = s.template ?: return
    if (s.busy) return
    val geometry = Geometries.toGeoJson(t.kind, thinned(s)) ?: return
    stopStreamJob()
    _state.update { it.copy(busy = true, stream = if (it.stream == StreamMode.Off) StreamMode.Off else StreamMode.Paused, problems = emptyList(), notice = null) }
    viewModelScope.launch {
      try {
        // A point placed at the GPS fix must meet the accuracy requirement, or the person decides.
        val placedAtFix = t.kind == GeometryKind.Point && fix != null &&
          s.vertices.lastOrNull() == LatLon(fix.lat, fix.lon)
        if (placedAtFix && !skipAccuracyGate) {
          val verdict = engine.judge(fix!!.accuracyM, requirement.collectionM, requirement.userM)
          if (verdict.flag && verdict.requiredM != null) {
            _state.update { it.copy(busy = false, accuracyWarning = AccuracyWarning(fix, verdict.requiredM)) }
            return@launch
          }
        }
        val problems = engine.validate(geometry, t.kind)
        if (problems.isNotEmpty()) {
          _state.update { it.copy(busy = false, problems = problems) }
        } else if (confirmLocation && !s.confirming && t.kind == GeometryKind.Point && fix != null) {
          // The collection asks to see a point placed at the GPS fix before it is kept: Save or nudge it.
          confirmFix = fix
          _state.update { it.copy(busy = false, confirming = true) }
        } else {
          val placed = PlacedFeature(t, geometry, fix)
          // Kept, marked as finished, until the form writes its draft (it does when it opens).
          if (t.kind != GeometryKind.Point && _resumable.value == null) {
            handedOnId = placed.id
            checkpointLock.withLock {
              runCatching { checkpoints.save(PlacementCheckpoint(t.id, s.vertices, s.stream != StreamMode.Off, placed.id, collectionId, collectionName, t.preset?.value)) }
            }
          }
          placedChannel.send(placed)
          stopAveraging()
          _state.update { CaptureUiState(templates = it.templates, averageEnabled = it.averageEnabled, streamPolicy = it.streamPolicy) }
          syncCheckpoint()
        }
      } catch (e: Throwable) {
        _state.update { it.copy(busy = false, problems = listOf(GeometryProblem("engine-error"))) }
      }
    }
  }

  /** The confirm step's Save: keep the point where it is (at the fix, or where it was nudged to). */
  fun confirmSave() {
    val s = _state.value
    if (!s.confirming || s.busy) return
    finish(fix = confirmFix, skipAccuracyGate = true)
  }

  /** The confirm step's nudge: put the point at the crosshair. A hand-placed point is no longer judged against the fix. */
  fun confirmMoveTo(center: LatLon?) {
    val s = _state.value
    if (!s.confirming || s.busy) return
    if (center == null) {
      _state.update { it.copy(notice = CaptureNotice.NoCenter) }
      return
    }
    confirmFix = null
    _state.update { it.copy(vertices = listOf(center), vertexAt = listOf(null), problems = emptyList(), notice = null) }
  }

  /** Leave the confirm step without keeping the point: back to placing. */
  fun confirmDiscard() {
    if (!_state.value.confirming) return
    confirmFix = null
    _state.update { it.copy(confirming = false, vertices = emptyList(), vertexAt = emptyList(), problems = emptyList(), notice = null) }
  }

  private fun addVertex(p: LatLon, streamedAt: Long? = null) {
    if (_state.value.busy) return
    _state.update {
      val kind = it.template?.kind
      val point = kind == GeometryKind.Point
      val next = if (point) listOf(p) else it.vertices + p
      val at = if (point) listOf(streamedAt) else it.vertexAt + streamedAt
      it.copy(vertices = next, vertexAt = at, problems = emptyList(), notice = null)
    }
    // A hand placed vertex is saved at once; streamed ones every few, so walking is not a write per second.
    if (streamedAt == null) {
      syncCheckpoint()
    } else if (++streamedSinceSave >= CHECKPOINT_EVERY) {
      syncCheckpoint()
    }
  }

  // ---- Streaming capture ----

  private var streamJob: Job? = null
  private var recorder = StreamRecorder(StreamPolicy())
  private var lastSeenFix = Long.MIN_VALUE

  /** Set the spacing and accuracy limit before (or between) streams. */
  fun setStreamPolicy(policy: StreamPolicy) {
    _state.update { it.copy(streamPolicy = policy) }
    spacingStore.save(SavedSpacing(policy.distanceM, policy.intervalMs, _streamFeet.value))
  }

  /** Metres (false) or feet (true) for the spacing chips; kept with the spacing. */
  fun setStreamFeet(feet: Boolean) {
    _streamFeet.value = feet
    val p = _state.value.streamPolicy
    spacingStore.save(SavedSpacing(p.distanceM, p.intervalMs, feet))
  }

  /**
   * The collection's required accuracy and the person's own stricter one for this device. The shared engine
   * picks the stricter and never the looser, and that decides both the point warning and streaming's skip limit.
   */
  fun setRequirement(collectionM: Double?, userM: Double?) {
    viewModelScope.launch {
      val resolved = runCatching { engine.judge(null, collectionM, userM).requiredM }.getOrNull()
      requirement = Requirement(collectionM, userM)
      setRequiredAccuracy(resolved)
    }
  }

  private data class Requirement(val collectionM: Double?, val userM: Double?)

  private var requirement = Requirement(null, null)

  /** Back off a point that was placed at a loose fix, to try for a better one. */
  fun waitForBetterFix() {
    _state.update { it.copy(accuracyWarning = null, vertices = emptyList(), vertexAt = emptyList()) }
  }

  /** Take the loose fix anyway; the point is stored flagged for review. */
  fun captureAnyway() {
    val w = _state.value.accuracyWarning ?: return
    _state.update { it.copy(accuracyWarning = null) }
    finish(w.fix, skipAccuracyGate = true)
  }

  /** The collection's required accuracy (already made stricter by the device setting), or null for the fallback limit. */
  fun setRequiredAccuracy(requiredM: Double?) {
    rejectLimitM = requiredM ?: AVERAGE_FALLBACK_REJECT_M
    _state.update {
      it.copy(streamPolicy = it.streamPolicy.copy(maxAccuracyM = requiredM ?: StreamPolicy.FALLBACK_MAX_ACCURACY_M))
    }
  }

  /** Start dropping vertices as the device moves. Only for a line or polygon, and only with a usable fix to follow. */
  fun startStream() {
    val s = _state.value
    val kind = s.template?.kind ?: return
    if (kind == GeometryKind.Point || s.stream == StreamMode.Running || s.busy) return
    if (s.phase != CapturePhase.Placing) return
    val st = location.state.value
    if (!st.permissionGranted) {
      _state.update { it.copy(notice = CaptureNotice.NoFix) }
      return
    }
    recorder = StreamRecorder(s.streamPolicy)
    lastSeenFix = Long.MIN_VALUE
    _state.update { it.copy(stream = StreamMode.Running, streamSkipped = if (s.stream == StreamMode.Off) 0 else it.streamSkipped, notice = null) }
    val kept = keepAlive.start()
    _state.update { it.copy(streamKeptAlive = kept) }
    streamJob?.cancel()
    streamJob = viewModelScope.launch {
      location.state.collect { st2 ->
        val fix = st2.fix ?: return@collect
        if (fix.elapsedMs == lastSeenFix) return@collect
        lastSeenFix = fix.elapsedMs
        if (GpsBanners.isStale(fix, location.nowElapsedMs())) return@collect
        val last = _state.value.vertices.lastOrNull()
        // The spacing can change while streaming; the next fix follows the new rule.
        recorder.policy = _state.value.streamPolicy
        when (recorder.offer(fix, last)) {
          StreamVerdict.Keep -> addVertex(LatLon(fix.lat, fix.lon), streamedAt = fix.elapsedMs)
          StreamVerdict.SkipAccuracy -> _state.update { it.copy(streamSkipped = it.streamSkipped + 1) }
          StreamVerdict.Skip -> Unit
        }
      }
    }
  }

  /** Stop following the device but keep the line; hand-placed vertices still work. */
  fun pauseStream() {
    if (_state.value.stream != StreamMode.Running) return
    stopStreamJob()
    _state.update { it.copy(stream = StreamMode.Paused) }
    syncCheckpoint()
  }

  fun resumeStream() {
    if (_state.value.stream != StreamMode.Paused) return
    startStream()
  }

  /** Drop the vertices streamed in the last [windowMs] (back to the last hand-placed vertex at most). */
  fun undoRecent(windowMs: Long = UNDO_WINDOW_MS) {
    val s = _state.value
    val newest = s.vertexAt.lastOrNull() ?: run { undo(); return }
    var keep = s.vertices.size
    while (keep > 0) {
      val at = s.vertexAt[keep - 1] ?: break
      if (newest - at > windowMs) break
      keep--
    }
    if (keep == s.vertices.size) return
    _state.update {
      it.copy(vertices = it.vertices.take(keep), vertexAt = it.vertexAt.take(keep), problems = emptyList(), notice = null)
    }
    syncCheckpoint()
  }

  private fun stopStreamJob() {
    streamJob?.cancel()
    streamJob = null
    keepAlive.stop()
  }

  /** Thin streamed runs, keeping the ends and every hand-placed vertex. */
  private fun thinned(s: CaptureUiState): List<LatLon> {
    if (s.vertices.size < 3 || s.vertexAt.none { it != null }) return s.vertices
    val handPlaced = s.vertexAt.indices.filter { s.vertexAt[it] == null }.toSet()
    return Thin.simplify(s.vertices, THIN_TOLERANCE_M, handPlaced).map { s.vertices[it] }
  }

  private fun freshFix(): GpsFix? {
    val st = location.state.value
    val fix = st.fix ?: return null
    return if (st.permissionGranted && !GpsBanners.isStale(fix, location.nowElapsedMs())) fix else null
  }

  private fun startAveraging() {
    stopAveraging()
    val averager = FixAverager(rejectOverM = rejectLimitM)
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
    // Also stops the keep-alive service, so backing out mid-stream leaves no notification or GPS watch.
    stopStreamJob()
    super.onCleared()
  }

  companion object {
    const val AVERAGE_FIXES = FixAverager.DEFAULT_TARGET

    /** Under trees a phone gives 6 to 15 m: with no requirement set, an average keeps fixes up to this. */
    const val AVERAGE_FALLBACK_REJECT_M = 10.0
    /** "Undo last seconds" removes streamed vertices from this long before the newest. */
    const val UNDO_WINDOW_MS = 10_000L
    /** A streamed shape is saved after this many new vertices. */
    const val CHECKPOINT_EVERY = 10

    /** How long a Resume waits for its collection to open before the offer comes back. */
    const val OPEN_WAIT_MS = 15_000L
    /** Streamed runs thin to this tolerance on finish. */
    const val THIN_TOLERANCE_M = 0.5
  }
}
