// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/**
 * Whether the device has a network right now, as a flow the screens
 * can read. Process-wide: [FieldApplication] owns one. [setOverride]
 * exists for the emulator tests, which cannot switch the radio off.
 */
class Connectivity(context: Context) {

  private val manager = context.applicationContext.getSystemService(ConnectivityManager::class.java)
  private var real: Boolean = currentlyOnline()

  @Volatile
  private var override: Boolean? = null

  private val _online = MutableStateFlow(real)
  val online: StateFlow<Boolean> get() = _online

  init {
    runCatching {
      manager?.registerDefaultNetworkCallback(
        object : ConnectivityManager.NetworkCallback() {
          override fun onAvailable(network: Network) = update(true)
          override fun onLost(network: Network) = update(false)
        },
      )
    }
  }

  /** Force the answer (true or false), or null to follow the device again. */
  fun setOverride(value: Boolean?) {
    override = value
    publish()
  }

  private fun update(value: Boolean) {
    real = value
    publish()
  }

  private fun publish() {
    _online.value = override ?: real
  }

  private fun currentlyOnline(): Boolean {
    val m = manager ?: return false
    val caps = m.getNetworkCapabilities(m.activeNetwork ?: return false) ?: return false
    return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
  }
}
