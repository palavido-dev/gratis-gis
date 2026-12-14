// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.gratisgis.field.core.network.OfflineEstimateOption

/** How much map detail to save. The person never sees zoom numbers. */
enum class DetailChoice(val maxZoom: Int) {
  Standard(14),
  CloseUp(16),
}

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

  /** The one line under the map: "About 142 MB: 109 records, streets, aerial." */
  fun totalLine(): String {
    if (options.isEmpty()) return ""
    val parts = ArrayList<String>()
    recordCount?.let { parts += if (it == 1) "1 record" else "$it records" }
    for (o in chosen) parts += o.name.lowercase()
    return "About ${formatSize(estimatedBytes)}: ${parts.joinToString(", ")}."
  }

  /** What to change when the box is too big, in plain words; null when it is fine. */
  fun overLimitAdvice(): String? {
    if (!overLimit) return null
    val raster = chosen.any { it.overLimit && it.basemapId != null }
    return when {
      detail == DetailChoice.CloseUp -> "This is too large. Zoom the box in or choose Standard detail."
      raster -> "This is too large for imagery. Zoom the box in or drop the imagery."
      else -> "This is too large. Zoom the box in."
    }
  }

  /** True when the phone should warn about a big download before it starts. */
  val largeDownload: Boolean get() = estimatedBytes >= LARGE_BYTES

  companion object {
    const val LARGE_BYTES = 250L * 1024 * 1024

    fun formatSize(bytes: Long): String = when {
      bytes >= 1024L * 1024 * 1024 -> String.format(java.util.Locale.US, "%.1f GB", bytes / (1024.0 * 1024 * 1024))
      bytes >= 1024L * 1024 -> "${Math.round(bytes / (1024.0 * 1024))} MB"
      bytes >= 1024L -> "${Math.round(bytes / 1024.0)} KB"
      else -> "$bytes B"
    }
  }
}
