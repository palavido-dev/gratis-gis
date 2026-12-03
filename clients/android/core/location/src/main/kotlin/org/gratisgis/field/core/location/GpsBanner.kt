// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.location

/** What the GPS banner says, from worst to best. */
enum class GpsBand { Excellent, Good, Fair, Poor, Unknown }

sealed interface GpsBanner {
  /** The app may not read the location. Placing by map still works. */
  data object NoPermission : GpsBanner

  /** Only approximate location is allowed; the GPS needs precise. Opens the app's settings. */
  data object ApproximateOnly : GpsBanner

  /** GPS is switched off in the system settings. */
  data object Off : GpsBanner

  /** Watching, no usable fix yet (none, or the last one is stale). */
  data object WaitingForFix : GpsBanner

  /** A fresh fix, banded by its accuracy. */
  data class Accuracy(
    val metres: Double?,
    val band: GpsBand,
    val satellitesUsed: Int?,
    val satellitesInView: Int?,
    /** Set when an external receiver supplies the fix. */
    val receiver: ReceiverInfo? = null,
  ) : GpsBanner
}

object GpsBanners {
  /** A fix older than this while GPS is on means the signal is lost. */
  const val STALE_AFTER_MS = 10_000L

  /**
   * Bands match the web runtime's `gpsAccuracyBand`: 5 m, 15 m and 50 m.
   * The design colours by band; a collection-wide threshold is not
   * configurable yet (the web has none either).
   */
  fun band(accuracyM: Double?): GpsBand = when {
    accuracyM == null -> GpsBand.Unknown
    accuracyM <= 5.0 -> GpsBand.Excellent
    accuracyM <= 15.0 -> GpsBand.Good
    accuracyM <= 50.0 -> GpsBand.Fair
    else -> GpsBand.Poor
  }

  fun isStale(fix: GpsFix, nowElapsedMs: Long, staleAfterMs: Long = STALE_AFTER_MS): Boolean =
    fix.ageMs(nowElapsedMs) > staleAfterMs

  fun of(state: LocationState, nowElapsedMs: Long): GpsBanner {
    if (!state.permissionGranted) return if (state.approximateOnly) GpsBanner.ApproximateOnly else GpsBanner.NoPermission
    if (!state.providerEnabled) return GpsBanner.Off
    val fix = state.fix
    if (fix == null || isStale(fix, nowElapsedMs)) return GpsBanner.WaitingForFix
    return GpsBanner.Accuracy(fix.accuracyM, band(fix.accuracyM), state.satellitesUsed, state.satellitesInView, state.receiver)
  }
}
