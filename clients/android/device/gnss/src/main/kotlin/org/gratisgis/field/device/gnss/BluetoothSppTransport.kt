// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import android.Manifest
import android.annotation.SuppressLint
import android.bluetooth.BluetoothManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import java.io.IOException
import java.util.UUID

/**
 * A Bluetooth Classic receiver over the Serial Port Profile, the link
 * nearly every survey-grade and consumer NMEA receiver offers. The
 * receiver is paired once in the system's Bluetooth settings; the app
 * only connects to a paired one, so it never scans and needs no scan
 * or location permission for this.
 *
 * Untested on hardware: written against the platform API and checked
 * on recorded NMEA logs only.
 */
class BluetoothSppTransport(context: Context) : GnssTransport {

  private val appContext = context.applicationContext

  @SuppressLint("MissingPermission")
  override fun open(choice: ReceiverChoice): GnssConnection {
    if (!hasPermission(appContext)) throw IOException(appContext.getString(R.string.link_bt_permission))
    val adapter = appContext.getSystemService(BluetoothManager::class.java)?.adapter
      ?: throw IOException(appContext.getString(R.string.link_bt_none))
    if (!adapter.isEnabled) throw IOException(appContext.getString(R.string.link_bt_off))
    val device = try {
      adapter.getRemoteDevice(choice.address)
    } catch (e: IllegalArgumentException) {
      throw IOException(appContext.getString(R.string.link_bt_bad_address, choice.name), e)
    }
    val socket = device.createRfcommSocketToServiceRecord(SPP_UUID)
    try {
      socket.connect()
    } catch (e: IOException) {
      runCatching { socket.close() }
      throw IOException(appContext.getString(R.string.link_bt_connect_failed, choice.name), e)
    }
    val input = socket.inputStream
    return object : GnssConnection {
      override fun read(buffer: ByteArray): Int = input.read(buffer)
      override fun close() {
        runCatching { socket.close() }
      }
    }
  }

  companion object {
    /** Bluetooth Serial Port Profile service class. */
    val SPP_UUID: UUID = UUID.fromString("00001101-0000-1000-8000-00805f9b34fb")

    /** Android 12 and later gate connecting to a paired device behind a runtime permission. */
    fun permissionNeeded(): String? =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) Manifest.permission.BLUETOOTH_CONNECT else null

    fun hasPermission(context: Context): Boolean {
      val p = permissionNeeded() ?: return true
      return context.checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED
    }

    /** The receivers already paired, for the picker. Empty without permission. */
    @SuppressLint("MissingPermission")
    fun pairedReceivers(context: Context): List<ReceiverChoice> {
      if (!hasPermission(context)) return emptyList()
      val adapter = context.getSystemService(BluetoothManager::class.java)?.adapter ?: return emptyList()
      return runCatching {
        adapter.bondedDevices.orEmpty()
          .map { ReceiverChoice(LinkKind.BLUETOOTH, it.address, it.name ?: it.address) }
          .sortedBy { it.name.lowercase() }
      }.getOrDefault(emptyList())
    }
  }
}
