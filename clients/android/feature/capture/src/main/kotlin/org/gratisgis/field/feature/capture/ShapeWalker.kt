// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.core.location.LocationSource
import org.gratisgis.field.feature.map.LatLon

/** What the walk is doing, for the draw screen. */
data class WalkState(
  /** The question being walked, or null when no walk is running. */
  val key: String? = null,
  /** Fixes skipped because they were looser than the accuracy the collection asks for. */
  val skipped: Int = 0,
  /** The accuracy fixes must meet, in metres. */
  val requiredM: Double = StreamPolicy.FALLBACK_MAX_ACCURACY_M,
  /** The newest fix was too loose to use (so the person knows nothing is being recorded). */
  val waitingForBetterFix: Boolean = false,
  /** False when the phone could not keep the walk going with the screen off, so it stops when the screen locks. */
  val keptAlive: Boolean = true,
  /** The walk has no usable position at all yet or any more (no permission, GPS off, or no fix). */
  val noFix: Boolean = false,
) {
  val running: Boolean get() = key != null
}

/**
 * Records a path or area as the person walks it: a point is added from each fix that meets the accuracy the collection
 * asks for (or the person's stricter setting) and is far enough from the last point. It lives with the form's view model,
 * not the screen, so it keeps going when the phone is locked, another app is open or the screen turns; the points are
 * handed to [onPoints] as they come (the form keeps them and saves them as it goes).
 */
class ShapeWalker(
  private val scope: CoroutineScope,
  private val location: LocationSource,
  private val keepAlive: StreamKeepAlive,
  /** The accuracy fixes must meet, null for the fallback limit. Read each time a walk starts. */
  private val requiredAccuracyM: suspend () -> Double?,
  /** The person's saved spacing, null for the default. */
  private val policy: () -> StreamPolicy = { StreamPolicy() },
  /** The signed-in person the walk belongs to (null when unknown). Someone else signing in ends it. */
  val owner: String? = null,
  /** Told when a walk starts, so the form can write its draft before anything else happens. */
  private val onStarted: (key: String) -> Unit = {},
  private val onPoints: (key: String, points: List<LatLon>) -> Unit,
) {
  init {
    synchronized(all) { all.add(java.lang.ref.WeakReference(this)) }
  }

  private val _state = MutableStateFlow(WalkState())
  val state: StateFlow<WalkState> get() = _state

  private var job: Job? = null
  private var watch: Job? = null
  private var fast: AutoCloseable? = null

  /** The points of the walk in progress. */
  private var points: List<LatLon> = emptyList()

  /** Start walking [key] from [current] points. The walk adds to them; nothing already drawn is touched. */
  fun start(key: String, current: List<LatLon>) {
    if (_state.value.running) stop()
    points = current
    val st = location.state.value
    if (!st.permissionGranted || st.approximateOnly) {
      _state.value = WalkState(noFix = true)
      return
    }
    // Called from a tap in the visible app, which is what lets the location service start.
    val kept = keepAlive.start()
    fast = location.requestFastUpdates()
    _state.value = WalkState(key = key, keptAlive = kept)
    onStarted(key)
    watch = scope.launch {
      // A receiver that has gone quiet (indoors, under trees) sends nothing to react to, so the screen is told here
      // that nothing is being recorded.
      while (true) {
        delay(WATCH_EVERY_MS)
        val fix = location.state.value.fix
        val quiet = fix == null || GpsBanners.isStale(fix, location.nowElapsedMs())
        if (quiet != _state.value.noFix) _state.update { it.copy(noFix = quiet) }
      }
    }
    job = scope.launch {
      val required = requiredAccuracyM() ?: StreamPolicy.FALLBACK_MAX_ACCURACY_M
      _state.update { it.copy(requiredM = required) }
      val recorder = StreamRecorder(policy().copy(maxAccuracyM = required))
      var lastSeen = Long.MIN_VALUE
      location.state.collect { st2 ->
        val fix = st2.fix
        if (fix == null || fix.elapsedMs == lastSeen) return@collect
        lastSeen = fix.elapsedMs
        if (GpsBanners.isStale(fix, location.nowElapsedMs())) {
          _state.update { it.copy(noFix = true) }
          return@collect
        }
        if (points.size >= ShapeAnswer.MAX_VERTICES) return@collect
        when (recorder.offer(fix, points.lastOrNull())) {
          StreamVerdict.Keep -> {
            points = points + LatLon(fix.lat, fix.lon)
            _state.update { it.copy(waitingForBetterFix = false, noFix = false) }
            onPoints(key, points)
          }
          StreamVerdict.SkipAccuracy -> _state.update { it.copy(skipped = it.skipped + 1, waitingForBetterFix = true, noFix = false) }
          StreamVerdict.Skip -> _state.update { it.copy(waitingForBetterFix = false, noFix = false) }
        }
      }
    }
  }

  /** Stop walking. The points walked so far stay with the form. */
  fun stop() {
    job?.cancel()
    job = null
    watch?.cancel()
    watch = null
    if (_state.value.running) keepAlive.stop()
    fast?.close()
    fast = null
    _state.value = WalkState()
  }

  /** Whether [key] is the question being walked. */
  fun isWalking(key: String): Boolean = _state.value.key == key

  companion object {
    private const val WATCH_EVERY_MS = 1_000L
    private val all = mutableListOf<java.lang.ref.WeakReference<ShapeWalker>>()

    /**
     * Ends the walks that do not belong to [subject], the person who just signed in. A session that ends by itself
     * does not end a walk (the person may be mid-walk); someone else signing in does.
     */
    fun stopIfNotFor(subject: String?) {
      val walkers = synchronized(all) {
        all.removeAll { it.get() == null }
        all.mapNotNull { it.get() }
      }
      walkers.filter { it.owner != null && it.owner != subject }.forEach { it.stop() }
    }

    /** Ends every walk now. Signing out calls it: nothing more is recorded for the person who left, even with the phone locked. */
    fun stopAll() {
      val walkers = synchronized(all) {
        all.removeAll { it.get() == null }
        all.mapNotNull { it.get() }
      }
      walkers.forEach { it.stop() }
    }
  }
}
