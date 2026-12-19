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
  }
}

/** How far the portal's build is, for the progress bar. */
data class BuildProgress(val percent: Int, val etaSeconds: Long?)

/**
 * Overall progress of the maps in [rows], or null when the portal has not said enough
 * to give an honest number (a map still queued, or no tile count yet). A finished map
 * counts as done. [elapsedMillis] is how long we have been waiting, used for a rough time left.
 */
fun PersonalAreaBuild.Companion.progress(rows: List<OfflineAreaWithPackage>, elapsedMillis: Long): BuildProgress? {
  var total = 0L
  var done = 0L
  for (row in rows) {
    val pkg = row.pending ?: row.current ?: return null
    val count = pkg.tileCount ?: return null
    if (count <= 0L) return null
    total += count
    done += if (pkg.status == "ready") count else if (pkg.status == "building") (pkg.tilesDone ?: 0L).coerceIn(0L, count) else return null
  }
  if (total <= 0L) return null
  val percent = (done * 100 / total).toInt().coerceIn(0, 99)
  val eta = if (elapsedMillis >= 10_000L && done > 0L && percent >= 3) elapsedMillis / 1000 * (total - done) / done else null
  return BuildProgress(percent, eta)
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
