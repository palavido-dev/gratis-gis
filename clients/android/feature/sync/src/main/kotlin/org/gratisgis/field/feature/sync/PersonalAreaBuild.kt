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

  /** A map could not be built; [reason] is the portal's words, when it gave any. */
  data class Failed(val reason: String?) : PersonalAreaBuild

  companion object {
    /**
     * [rows] is the area's streets row followed by its imagery rows (the
     * list the offline screen shows). A failure only counts while
     * nothing newer is pending, so a rebuild in progress is waiting.
     */
    fun of(rows: List<OfflineAreaWithPackage>): PersonalAreaBuild {
      if (rows.isEmpty()) return Waiting
      var waiting = false
      for (row in rows) {
        val ready = row.current?.takeIf { it.status == "ready" }
        when {
          ready != null -> Unit
          row.pending == null && row.lastFailure != null -> return Failed(row.lastFailure?.error)
          else -> waiting = true
        }
      }
      return if (waiting) Waiting else Ready
    }
  }
}
