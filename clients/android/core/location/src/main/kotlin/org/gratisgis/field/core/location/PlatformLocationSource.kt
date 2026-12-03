// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.location

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.GnssStatus
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.os.Looper
import android.os.SystemClock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update

/**
 * The platform `LocationManager` (decision D3: no Play Services, so it
 * works on phones without Google and gives raw GNSS). The GPS provider
 * delivers fixes once a second while placing (every 4 seconds when idle) and `GnssStatus` the satellites used and
 * in view. Foreground only (D9): [start] registers, [stop] unregisters,
 * and nothing runs in between that the screen did not ask for.
 */
class PlatformLocationSource(context: Context) : LocationSource {

  private val appContext = context.applicationContext
  private val manager = appContext.getSystemService(Context.LOCATION_SERVICE) as LocationManager
  private val main = Looper.getMainLooper()

  private val _state = MutableStateFlow(
    LocationState(permissionGranted = granted(), approximateOnly = approximate(), providerEnabled = gpsEnabled()),
  )
  override val state: StateFlow<LocationState> get() = _state

  private var watching = false

  /** How many callers want the fast rate (placing, moving, the Location screen). */
  private var fastHolders = 0
  private var registeredInterval = 0L

  private val listener = object : LocationListener {
    override fun onLocationChanged(location: Location) {
      _state.update { it.copy(fix = location.toFix(it.satellitesUsed), providerEnabled = true) }
    }

    override fun onProviderEnabled(provider: String) {
      if (provider == LocationManager.GPS_PROVIDER) _state.update { it.copy(providerEnabled = true) }
    }

    override fun onProviderDisabled(provider: String) {
      if (provider == LocationManager.GPS_PROVIDER) _state.update { it.copy(providerEnabled = false) }
    }
  }

  private val gnss = object : GnssStatus.Callback() {
    override fun onSatelliteStatusChanged(status: GnssStatus) {
      var used = 0
      for (i in 0 until status.satelliteCount) if (status.usedInFix(i)) used++
      _state.update { it.copy(satellitesUsed = used, satellitesInView = status.satelliteCount) }
    }

    override fun onStopped() {
      _state.update { it.copy(satellitesUsed = null, satellitesInView = null) }
    }
  }

  override fun refreshPermission() {
    _state.update { it.copy(permissionGranted = granted(), approximateOnly = approximate(), providerEnabled = gpsEnabled()) }
  }

  @SuppressLint("MissingPermission")
  @Synchronized
  override fun start() {
    refreshPermission()
    if (watching || !granted()) return
    // A device with no GPS provider (some tablets) just never gets a fix.
    if (!manager.allProviders.contains(LocationManager.GPS_PROVIDER)) return
    registeredInterval = currentInterval()
    manager.requestLocationUpdates(LocationManager.GPS_PROVIDER, registeredInterval, 0f, listener, main)
    manager.registerGnssStatusCallback(gnss, android.os.Handler(main))
    watching = true
    // Show the last fix the system already holds, flagged by its own age.
    manager.getLastKnownLocation(LocationManager.GPS_PROVIDER)?.let { last ->
      _state.update { it.copy(fix = it.fix ?: last.toFix(null)) }
    }
  }

  private fun currentInterval() = if (fastHolders > 0) FAST_INTERVAL_MS else IDLE_INTERVAL_MS

  @SuppressLint("MissingPermission")
  @Synchronized
  override fun requestFastUpdates(): AutoCloseable {
    fastHolders += 1
    retune()
    var released = false
    return AutoCloseable {
      synchronized(this) {
        if (!released) {
          released = true
          fastHolders -= 1
          retune()
        }
      }
    }
  }

  /** Register again at the rate now wanted, when the GPS is being watched at another one. */
  @SuppressLint("MissingPermission")
  private fun retune() {
    if (!watching || registeredInterval == currentInterval()) return
    manager.removeUpdates(listener)
    registeredInterval = currentInterval()
    manager.requestLocationUpdates(LocationManager.GPS_PROVIDER, registeredInterval, 0f, listener, main)
  }

  @Synchronized
  override fun stop() {
    if (!watching) return
    manager.removeUpdates(listener)
    manager.unregisterGnssStatusCallback(gnss)
    watching = false
  }

  override fun nowElapsedMs(): Long = SystemClock.elapsedRealtime()

  private fun granted(): Boolean =
    appContext.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED

  /** Only coarse location is allowed (the person chose "Approximate"). */
  private fun approximate(): Boolean =
    !granted() && appContext.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

  private fun gpsEnabled(): Boolean = runCatching { manager.isProviderEnabled(LocationManager.GPS_PROVIDER) }.getOrDefault(false)

  private fun Location.toFix(satellitesUsed: Int?) = GpsFix(
    lat = latitude,
    lon = longitude,
    accuracyM = if (hasAccuracy()) accuracy.toDouble() else null,
    altitudeM = if (hasAltitude()) altitude else null,
    altitudeAccuracyM = if (hasVerticalAccuracy()) verticalAccuracyMeters.toDouble() else null,
    headingDeg = if (hasBearing()) bearing.toDouble() else null,
    speedMps = if (hasSpeed()) speed.toDouble() else null,
    fixAtMs = time,
    elapsedMs = elapsedRealtimeNanos / 1_000_000,
    satellitesUsed = satellitesUsed,
  )

  private companion object {
    /** While placing, moving a vertex or on the Location screen. */
    const val FAST_INTERVAL_MS = 1000L

    /** The map sitting idle: the accuracy readout does not need more. */
    const val IDLE_INTERVAL_MS = 4000L
  }
}
