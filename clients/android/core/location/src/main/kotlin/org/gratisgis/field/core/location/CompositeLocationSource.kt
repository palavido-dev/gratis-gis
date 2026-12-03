// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.location

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch

/** Which of two sources a state should report; pure, so it is tested without a radio. */
object LocationMerge {
  /**
   * An external receiver's fix is used while it is this fresh. Receivers
   * send at 1 to 10 Hz; five seconds without a fix means the link or the
   * sky is gone, and the device's own GPS takes over until it returns.
   */
  const val EXTERNAL_STALE_MS = 5_000L

  fun merge(device: LocationState, external: LocationState, nowElapsedMs: Long): LocationState {
    val fix = external.fix
    val receiver = external.receiver
    if (fix == null || receiver == null || GpsBanners.isStale(fix, nowElapsedMs, EXTERNAL_STALE_MS)) return device
    // A receiver needs no location permission, so with one feeding the
    // fix the screen should not nag for it.
    return device.copy(
      permissionGranted = true,
      approximateOnly = false,
      providerEnabled = true,
      fix = fix,
      satellitesUsed = fix.satellitesUsed ?: external.satellitesUsed,
      satellitesInView = external.satellitesInView,
      receiver = receiver,
    )
  }
}

/**
 * The device's own location with an optional external receiver on top
 * (G1). Everything that reads [LocationSource] (capture, the banner, the
 * track log) gets the receiver's fix when one is flowing, and the
 * phone's when not, without knowing which.
 */
class CompositeLocationSource(
  private val device: LocationSource,
  private val external: LocationSource,
) : LocationSource {

  private val _state = MutableStateFlow(device.state.value)
  override val state: StateFlow<LocationState> get() = _state

  private var scope: CoroutineScope? = null
  private var watchers = 0

  /** Calls nest: the screen and the track service may both hold it open. */
  @Synchronized
  override fun start() {
    watchers += 1
    if (watchers > 1) {
      device.refreshPermission()
      return
    }
    device.start()
    external.start()
    val s = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    scope = s
    val publish = { _state.value = LocationMerge.merge(device.state.value, external.state.value, device.nowElapsedMs()) }
    publish()
    s.launch { device.state.collect { publish() } }
    s.launch { external.state.collect { publish() } }
    // A receiver that goes quiet sends nothing to re-judge it by: look again every second.
    s.launch {
      while (true) {
        delay(1_000)
        publish()
      }
    }
  }

  @Synchronized
  override fun stop() {
    if (watchers == 0) return
    watchers -= 1
    if (watchers > 0) return
    device.stop()
    external.stop()
    scope?.cancel()
    scope = null
  }

  override fun refreshPermission() = device.refreshPermission()

  override fun nowElapsedMs(): Long = device.nowElapsedMs()
}
