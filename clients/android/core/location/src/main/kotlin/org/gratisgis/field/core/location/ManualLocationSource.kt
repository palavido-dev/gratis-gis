// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.location

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update

/**
 * A [LocationSource] the caller drives. For tests, and for the
 * emulator tests that put a fix at an exact place without the radio.
 */
class ManualLocationSource(
  permissionGranted: Boolean = true,
  providerEnabled: Boolean = true,
  approximateOnly: Boolean = false,
  private val clock: () -> Long = { android.os.SystemClock.elapsedRealtime() },
) : LocationSource {

  private val _state = MutableStateFlow(
    LocationState(permissionGranted = permissionGranted, approximateOnly = approximateOnly, providerEnabled = providerEnabled),
  )
  override val state: StateFlow<LocationState> get() = _state

  @Volatile
  var started = false
    private set

  override fun start() {
    started = true
  }

  override fun stop() {
    started = false
  }

  /** How many callers want the fast rate now, so tests can check the idle map does not. */
  @Volatile
  var fastHolders = 0
    private set

  override fun requestFastUpdates(): AutoCloseable {
    synchronized(this) { fastHolders += 1 }
    var released = false
    return AutoCloseable {
      synchronized(this) {
        if (!released) {
          released = true
          fastHolders -= 1
        }
      }
    }
  }

  override fun refreshPermission() = Unit

  override fun nowElapsedMs(): Long = clock()

  fun setPermission(granted: Boolean) = _state.update { it.copy(permissionGranted = granted) }

  fun setApproximateOnly(on: Boolean) = _state.update { it.copy(approximateOnly = on) }

  fun setProviderEnabled(enabled: Boolean) = _state.update { it.copy(providerEnabled = enabled) }

  /** Deliver a fix taken now. */
  fun emit(
    lat: Double,
    lon: Double,
    accuracyM: Double? = 3.0,
    satellitesUsed: Int? = 12,
    satellitesInView: Int? = 18,
  ) = emit(
    GpsFix(
      lat = lat,
      lon = lon,
      accuracyM = accuracyM,
      fixAtMs = System.currentTimeMillis(),
      elapsedMs = clock(),
      satellitesUsed = satellitesUsed,
    ),
    satellitesInView,
  )

  fun emit(fix: GpsFix, satellitesInView: Int? = null) = _state.update {
    it.copy(fix = fix, satellitesUsed = fix.satellitesUsed, satellitesInView = satellitesInView)
  }
}
