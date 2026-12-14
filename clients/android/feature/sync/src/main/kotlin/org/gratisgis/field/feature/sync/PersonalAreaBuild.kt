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
