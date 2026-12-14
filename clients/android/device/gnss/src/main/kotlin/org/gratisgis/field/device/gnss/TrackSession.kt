// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import org.gratisgis.field.core.location.GpsFix
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/** Where a recording is saved. The app implements it over Room; tests over a list. */
interface TrackStore {
  suspend fun begin(id: String, name: String, startedAt: String)
  suspend fun addPoint(trackId: String, point: TrackPoint)
  suspend fun progress(trackId: String, pointCount: Int, distanceM: Double)
  suspend fun finish(trackId: String, endedAt: String, pointCount: Int, distanceM: Double)
}

/** What the notification and the Location screen show while recording. */
data class TrackProgress(val pointCount: Int = 0, val distanceM: Double = 0.0)

/**
 * One recording: fixes in, kept points out to the store. The clock and
 * the id come from the caller so the session is deterministic.
 */
class TrackSession(
  val id: String,
  private val store: TrackStore,
  private val policy: TrackPolicy = TrackPolicy(),
  /** The word a track's default name starts with (translated by the caller; the name is stored as it was made). */
  private val namePrefix: String = "Track",
) {
  private val recorder = TrackRecorder(policy)

  val progress: TrackProgress get() = TrackProgress(recorder.pointCount, recorder.distanceM)

  private var lastFixAt: Long? = null

  suspend fun start(startedAtMs: Long) {
    store.begin(id, defaultName(startedAtMs, namePrefix), iso(startedAtMs))
  }

  /** Offer a fix; returns true when it became a track point. [external] marks a receiver's fix. */
  suspend fun onFix(fix: GpsFix, external: Boolean): Boolean {
    val point = TrackPoint(fix.lat, fix.lon, fix.altitudeM, fix.accuracyM, fix.speedMps, fix.fixAtMs, if (external) "external" else "device")
    if (!recorder.offer(point)) return false
    lastFixAt = fix.fixAtMs
    store.addPoint(id, point)
    store.progress(id, recorder.pointCount, recorder.distanceM)
    return true
  }

  /** End the recording at [endedAtMs] (the last kept fix's time when the app was killed). */
  suspend fun finish(endedAtMs: Long) {
    store.finish(id, iso(endedAtMs), recorder.pointCount, recorder.distanceM)
  }

  companion object {
    private val NAME_FORMAT = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm").withZone(ZoneOffset.UTC)

    fun defaultName(startedAtMs: Long, prefix: String = "Track"): String = "$prefix " + NAME_FORMAT.format(Instant.ofEpochMilli(startedAtMs)) + " UTC"

    fun iso(ms: Long): String = Instant.ofEpochMilli(ms).toString()
  }
}
