// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import org.gratisgis.field.core.network.OfflineAreaWithPackage

/**
 * Where a map the person asked for on their phone stands on the portal.
 * The portal builds the streets map and each imagery map on its own, so
 * the phone waits until every one it asked for is ready.
 */
sealed interface PersonalAreaBuild {
  /** Every map is ready to download. */
  data object Ready : PersonalAreaBuild

  /** At least one map is still being prepared. */
  data object Waiting : PersonalAreaBuild

  /** The portal no longer lists the area (deleted elsewhere, or tidied away). */
  data object Missing : PersonalAreaBuild

  /** A map could not be built; [reason] is the portal's words, when it gave any. */
  data class Failed(val reason: String?) : PersonalAreaBuild

  companion object {
    /**
     * [rows] is the area's streets row followed by its imagery rows (the
     * list the offline screen shows). A failure only counts while
     * nothing newer is pending, so a rebuild in progress is waiting.
     * An empty list means the area is gone. With [rebuilding] a ready
     * file does not count while a newer build is pending, so a refresh
     * downloads the new file and not the old one.
     */
    fun of(rows: List<OfflineAreaWithPackage>, rebuilding: Boolean = false): PersonalAreaBuild {
      if (rows.isEmpty()) return Missing
      var waiting = false
      for (row in rows) {
        val ready = row.current?.takeIf { it.status == "ready" }
        when {
          rebuilding && row.pending != null -> waiting = true
          ready != null -> Unit
          row.pending == null && row.lastFailure != null -> return Failed(row.lastFailure?.error)
          else -> waiting = true
        }
      }
      return if (waiting) Waiting else Ready
    }

    /**
     * Like [of], but an imagery map that failed does not stop the rest: the streets map is the first
     * row, and only its failure fails the download. A failed imagery map is left out (see [failedImagery])
     * so the maps that are ready still arrive, and the screen can say what went wrong with the imagery.
     */
    fun lenient(rows: List<OfflineAreaWithPackage>, rebuilding: Boolean = false): PersonalAreaBuild {
      if (rows.isEmpty()) return Missing
      var waiting = false
      rows.forEachIndexed { index, row ->
        val ready = row.current?.takeIf { it.status == "ready" }
        when {
          rebuilding && row.pending != null -> waiting = true
          ready != null -> Unit
          row.pending == null && row.lastFailure != null -> if (index == 0) return Failed(row.lastFailure?.error)
          else -> waiting = true
        }
      }
      return if (waiting) Waiting else Ready
    }

    /** The imagery rows (not the first) whose build failed with nothing newer pending, and are not ready. */
    fun failedImagery(rows: List<OfflineAreaWithPackage>): List<OfflineAreaWithPackage> =
      rows.drop(1).filter { row -> row.current?.status != "ready" && row.pending == null && row.lastFailure != null }
  }
}

/** How far the portal's build is, for the progress bar. [done] and [total] are tiles over all the area's maps. */
data class BuildProgress(val percent: Int, val etaSeconds: Long?, val done: Long = 0L, val total: Long = 0L)

/**
 * Overall progress of the maps in [rows], or null when the portal has not said enough
 * to give an honest number (a map still queued, no tile count yet, or a build that has not
 * reported any tiles, as an older portal never does). A finished map counts as done.
 * The time left is not given here; see [BuildEta].
 */
fun PersonalAreaBuild.Companion.progress(rows: List<OfflineAreaWithPackage>, @Suppress("UNUSED_PARAMETER") elapsedMillis: Long = 0L): BuildProgress? {
  var total = 0L
  var done = 0L
  for (row in rows) {
    val pkg = row.pending ?: row.current ?: return null
    val count = pkg.tileCount ?: return null
    if (count <= 0L) return null
    total += count
    done += if (pkg.status == "ready") count else if (pkg.status == "building") (pkg.tilesDone ?: return null).coerceIn(0L, count) else return null
  }
  if (total <= 0L) return null
  return BuildProgress((done * 100 / total).toInt().coerceIn(0, 99), null, done, total)
}

/**
 * A rough time left from the rate between polls, measured from the first poll that showed
 * any tiles done, so the wait in the queue does not count as slow building.
 */
class BuildEta {
  private var baseMillis = -1L
  private var baseDone = 0L

  fun update(p: BuildProgress?, elapsedMillis: Long): Long? {
    if (p == null || p.done <= 0L) return null
    if (baseMillis < 0L) {
      baseMillis = elapsedMillis
      baseDone = p.done
      return null
    }
    val tiles = p.done - baseDone
    val millis = elapsedMillis - baseMillis
    if (tiles <= 0L || millis < 10_000L) return null
    return millis * (p.total - p.done) / tiles / 1000
  }
}

/**
 * Run [block], trying again after a pause when it throws, up to
 * [attempts] times in all. A long build on a weak signal is the normal
 * case, so one dropped request must not end the wait. Cancellation is
 * never retried.
 */
suspend fun <T> retrying(attempts: Int = 4, firstPauseMillis: Long = 2_000L, block: suspend () -> T): T {
  var pause = firstPauseMillis
  var last: Throwable? = null
  repeat(attempts) { attempt ->
    try {
      return block()
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (t: Throwable) {
      last = t
      if (attempt < attempts - 1) {
        kotlinx.coroutines.delay(pause)
        pause *= 2
      }
    }
  }
  throw last ?: IllegalStateException("retry failed")
}

/**
 * Why a download of an area chosen on the phone stopped, as a code the
 * screen can put in the person's own language. [detail] is the portal's
 * own words when it gave any (a map it could not build), shown as it is.
 * [recordsSaved] is set once the records had arrived, so the screen can
 * say they are on the phone even though the map is not.
 */
class DownloadFailure(
  val code: Code,
  val detail: String? = null,
  val recordsSaved: Boolean = false,
) : Exception(detail ?: code.name) {
  enum class Code { NotConnected, AreaGone, MapNotReady, MapFailed }

  fun withRecordsSaved() = DownloadFailure(code, detail, recordsSaved = true)
}
