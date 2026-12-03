// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import org.gratisgis.field.core.database.TrackDao
import org.gratisgis.field.core.database.TrackEntity
import org.gratisgis.field.core.database.TrackPointEntity
import java.io.File

/** Tracks in Room. [ownerUserId] and [portal] stamp each new track with who recorded it. */
class RoomTrackStore(
  private val dao: TrackDao,
  private val ownerUserId: String?,
  private val portal: String?,
) : TrackStore {

  override suspend fun begin(id: String, name: String, startedAt: String) {
    dao.insertTrack(TrackEntity(id = id, name = name, startedAt = startedAt, ownerUserId = ownerUserId, portal = portal))
  }

  override suspend fun addPoint(trackId: String, point: TrackPoint) {
    dao.insertPoint(
      TrackPointEntity(
        trackId = trackId,
        lat = point.lat,
        lon = point.lon,
        altitudeM = point.altitudeM,
        accuracyM = point.accuracyM,
        speedMps = point.speedMps,
        fixAtMs = point.fixAtMs,
        source = point.source,
      ),
    )
  }

  override suspend fun progress(trackId: String, pointCount: Int, distanceM: Double) {
    dao.updateProgress(trackId, pointCount, distanceM)
  }

  override suspend fun finish(trackId: String, endedAt: String, pointCount: Int, distanceM: Double) {
    dao.finish(trackId, endedAt, pointCount, distanceM)
  }
}

object Tracks {
  /**
   * A track still open when the process died (a kill, a crash, a flat
   * battery) is closed at its last point so it lists as a finished walk.
   */
  suspend fun closeInterrupted(dao: TrackDao) {
    val open = dao.unfinished() ?: return
    val last = dao.points(open.id).lastOrNull()
    val endMs = last?.fixAtMs ?: java.time.Instant.parse(open.startedAt).toEpochMilli()
    dao.finish(open.id, TrackSession.iso(endMs), open.pointCount, open.distanceM)
  }

  suspend fun gpx(dao: TrackDao, id: String): Pair<TrackEntity, String>? {
    val track = dao.get(id) ?: return null
    val points = dao.points(id).map { TrackPoint(it.lat, it.lon, it.altitudeM, it.accuracyM, it.speedMps, it.fixAtMs, it.source) }
    return track to GpxWriter.write(track.name, points)
  }

  /** The system share sheet for [id] as a GPX file (written to the app's cache, handed over by FileProvider). */
  suspend fun shareIntent(context: Context, dao: TrackDao, id: String): Intent? {
    val (track, xml) = gpx(dao, id) ?: return null
    val dir = File(context.cacheDir, "tracks").apply { mkdirs() }
    val file = File(dir, track.name.replace(Regex("[^A-Za-z0-9._-]+"), "_") + ".gpx")
    file.writeText(xml)
    val uri = FileProvider.getUriForFile(context, context.packageName + ".tracks", file)
    return Intent(Intent.ACTION_SEND)
      .setType("application/gpx+xml")
      .putExtra(Intent.EXTRA_STREAM, uri)
      .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
  }
}
