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
  /** The external receiver the fix came from, null when it is the device's own GPS (G1). */
  val receiver: ReceiverInfo? = null,
)

/**
 * What the status strip and the Location screen say about an external
 * receiver (design 1k): its name, how it is connected, the fix quality
 * label from the GGA code ("RTK fixed"), and the dilution figures.
 */
data class ReceiverInfo(
  val name: String,
  /** `bluetooth` or `usb`. */
  val connection: String,
  /** GGA fix quality code; 0 means connected but no fix yet. */
  val fixType: Int = 0,
  val hdop: Double? = null,
  val pdop: Double? = null,
  val correctionAgeS: Double? = null,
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

  /**
   * Keep watching until the returned handle is closed, whatever [start] and
   * [stop] do in the meantime. For the Location screen and the track log,
   * which outlive the map's own lifecycle.
   */
  fun hold(): AutoCloseable {
    start()
    return AutoCloseable { stop() }
  }

  /**
   * Ask for the fastest position updates (about once a second) until the returned handle is
   * closed. Without one, the phone's GPS is read every few seconds, enough for the accuracy
   * readout but kinder to the battery. Placing a feature, moving a vertex and the Location
   * screen ask for it; the map sitting idle does not.
   */
  fun requestFastUpdates(): AutoCloseable = AutoCloseable {}

  /** Read the permission again, after the system prompt answered. */
  fun refreshPermission()

  /** Monotonic now, the clock [GpsFix.ageMs] is measured on. */
  fun nowElapsedMs(): Long
}
