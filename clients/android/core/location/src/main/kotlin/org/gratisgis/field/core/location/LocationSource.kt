// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.location

import kotlinx.coroutines.flow.StateFlow

/** What the device's receiver says right now. */
data class LocationState(
  /** Whether the app may read the device location at all. */
  val permissionGranted: Boolean = false,
  /**
   * The person chose "Approximate" in the system dialog: only coarse
   * location is allowed. The GPS provider needs precise location, so
   * nothing can be watched until they allow it in the settings.
   */
  val approximateOnly: Boolean = false,
  /** Whether the GPS provider is switched on in system settings. */
  val providerEnabled: Boolean = true,
  /** The latest fix since [LocationSource.start], null before the first. */
  val fix: GpsFix? = null,
  val satellitesUsed: Int? = null,
  val satellitesInView: Int? = null,
)

/** The permissions to ask for. Both, always: Android 12 and later ignore a request for precise location alone. */
object LocationPermissions {
  val REQUEST: Array<String> = arrayOf(
    android.Manifest.permission.ACCESS_FINE_LOCATION,
    android.Manifest.permission.ACCESS_COARSE_LOCATION,
  )
}

/**
 * The device position, foreground only (decision D9): nothing is read
 * between [start] and [stop], and the screen calls them from its
 * lifecycle. The one implementation that touches the platform is
 * [PlatformLocationSource]; tests use [ManualLocationSource].
 */
interface LocationSource {
  val state: StateFlow<LocationState>

  /** Begin watching. Does nothing without permission; call again after it is granted. */
  fun start()

  fun stop()

  /** Read the permission again, after the system prompt answered. */
  fun refreshPermission()

  /** Monotonic now, the clock [GpsFix.ageMs] is measured on. */
  fun nowElapsedMs(): Long
}
