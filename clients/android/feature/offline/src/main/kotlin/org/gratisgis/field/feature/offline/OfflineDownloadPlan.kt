// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.gratisgis.field.core.network.OfflineEstimateOption

/** How much map detail to save. The person never sees zoom numbers. */
enum class DetailChoice(val maxZoom: Int) {
  Standard(14),
  CloseUp(16),
}

/** What to change when the box is too big. */
enum class OverLimitReason { Streets, Imagery, CloseUp }

/** What the person has chosen on the one-step download screen, before pressing Download. */
data class OfflineDownloadPlan(
  val detail: DetailChoice = DetailChoice.Standard,
  /** Imagery basemaps ticked. Streets are always included. */
  val imageryIds: Set<String> = emptySet(),
  /** The portal's estimate for the box at this detail: streets first, then each imagery basemap. */
  val options: List<OfflineEstimateOption> = emptyList(),
  /** Records the download will bring, or null when not known yet. */
  val recordCount: Int? = null,
) {
  /** The imagery the person may tick: the portal's own verdict, nothing else. */
  val imagery: List<OfflineEstimateOption> get() = options.filter { it.basemapId != null }

  private val streets: OfflineEstimateOption? get() = options.firstOrNull { it.basemapId == null }

  /** The options that will be built: streets plus each ticked imagery map that is allowed. */
  val chosen: List<OfflineEstimateOption>
    get() = listOfNotNull(streets) + imagery.filter { it.basemapId in imageryIds && it.allowed }

  val estimatedBytes: Long get() = chosen.sumOf { it.estimatedBytes }

  /** True when a chosen map is over the portal's limit for this box, so Download stays off. */
  val overLimit: Boolean get() = chosen.any { it.overLimit }

  /** Ticking a map the portal disallows does nothing, so Download can never ask for it. */
  fun toggled(basemapId: String): OfflineDownloadPlan {
    val option = imagery.firstOrNull { it.basemapId == basemapId }
    if (option == null || !option.allowed) return this
    return copy(imageryIds = if (basemapId in imageryIds) imageryIds - basemapId else imageryIds + basemapId)
  }

  /** The ids to send with the request: only allowed maps that are ticked. */
  fun requestedBasemapIds(): List<String> = chosen.mapNotNull { it.basemapId }

  /** Names of the chosen maps for the total line (streets, then each imagery map), as the portal named them. */
  fun chosenNames(): List<String> = chosen.map { it.name }

  /** Why Download is off because the box is too big, so the screen can say what to change in the person's language. */
  fun overLimitReason(): OverLimitReason? {
    if (!overLimit) return null
    val raster = chosen.any { it.overLimit && it.basemapId != null }
    return when {
      detail == DetailChoice.CloseUp -> OverLimitReason.CloseUp
      raster -> OverLimitReason.Imagery
      else -> OverLimitReason.Streets
    }
  }

  /** True when the phone should warn about a big download before it starts. */
  val largeDownload: Boolean get() = estimatedBytes >= LARGE_BYTES

  companion object {
    const val LARGE_BYTES = 250L * 1024 * 1024
  }
}

/** How much of the chosen box the portal's streets file has tiles for. */
enum class StreetsCoverage {
  /** All of it, or the portal did not say (no warning). */
  Full,

  /** Some of it: the rest will be blank. */
  Partly,

  /** None of it: the map would be blank. */
  None;

  companion object {
    /** `box` and `coverage` are west, south, east, north in degrees. A null coverage means no limit is known. */
    fun of(box: List<Double>, coverage: List<Double>?): StreetsCoverage {
      if (coverage == null || coverage.size != 4 || box.size != 4) return Full
      val overlaps = box[0] < coverage[2] && box[2] > coverage[0] && box[1] < coverage[3] && box[3] > coverage[1]
      if (!overlaps) return None
      val inside = box[0] >= coverage[0] && box[2] <= coverage[2] && box[1] >= coverage[1] && box[3] <= coverage[3]
      return if (inside) Full else Partly
    }
  }
}
