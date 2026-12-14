// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import androidx.core.content.ContextCompat
import java.io.IOException

/**
 * A receiver plugged into the USB port (USB host mode), spoken to as a
 * CDC ACM serial port. That covers the common receivers (u-blox and
 * most survey units present as CDC ACM). Chips that need a vendor driver
 * (FTDI, CP210x, CH34x) are not supported yet and say so.
 *
 * Untested on hardware: written against the platform API and checked
 * on recorded NMEA logs only.
 */
class UsbSerialTransport(context: Context) : GnssTransport {

  private val appContext = context.applicationContext
  private val manager = appContext.getSystemService(Context.USB_SERVICE) as UsbManager

  override fun open(choice: ReceiverChoice): GnssConnection {
    val device = manager.deviceList.values.firstOrNull { idOf(it) == choice.address }
      ?: throw IOException(appContext.getString(R.string.link_usb_unplugged, choice.name))
    if (!manager.hasPermission(device)) throw IOException(appContext.getString(R.string.link_usb_not_allowed, choice.name))
    val link = manager.openDevice(device) ?: throw IOException(appContext.getString(R.string.link_usb_open_failed, choice.name))
    try {
      val control = (0 until device.interfaceCount).map(device::getInterface)
        .firstOrNull { it.interfaceClass == UsbConstants.USB_CLASS_COMM }
      val data = (0 until device.interfaceCount).map(device::getInterface)
        .firstOrNull { it.interfaceClass == UsbConstants.USB_CLASS_CDC_DATA }
        ?: throw IOException(appContext.getString(R.string.link_usb_not_serial, choice.name))
      val inEndpoint = (0 until data.endpointCount).map(data::getEndpoint).firstOrNull {
        it.type == UsbConstants.USB_ENDPOINT_XFER_BULK && it.direction == UsbConstants.USB_DIR_IN
      } ?: throw IOException(appContext.getString(R.string.link_usb_no_input, choice.name))
      if (control != null) check(link.claimInterface(control, true)) { appContext.getString(R.string.link_usb_claim_control) }
      check(link.claimInterface(data, true)) { appContext.getString(R.string.link_usb_claim_data) }
      if (control != null) setLineCoding(link, control, choice.baudRate)
      return UsbLink(manager, device, link, data, control, inEndpoint)
    } catch (e: Exception) {
      link.close()
      throw if (e is IOException) e else IOException(e.message ?: appContext.getString(R.string.link_usb_open_failed, choice.name), e)
    }
  }

  private fun setLineCoding(link: UsbDeviceConnection, control: UsbInterface, baud: Int) {
    // SET_LINE_CODING: baud (4 bytes, little endian), 1 stop bit, no parity, 8 data bits.
    val coding = byteArrayOf(
      (baud and 0xFF).toByte(), ((baud shr 8) and 0xFF).toByte(),
      ((baud shr 16) and 0xFF).toByte(), ((baud shr 24) and 0xFF).toByte(),
      0, 0, 8,
    )
    link.controlTransfer(0x21, 0x20, 0, control.id, coding, coding.size, TIMEOUT_MS)
    // SET_CONTROL_LINE_STATE: DTR and RTS on, which some receivers wait for before they talk.
    link.controlTransfer(0x21, 0x22, 0x03, control.id, null, 0, TIMEOUT_MS)
  }

  private class UsbLink(
    private val manager: UsbManager,
    private val device: UsbDevice,
    private val link: UsbDeviceConnection,
    private val data: UsbInterface,
    private val control: UsbInterface?,
    private val inEndpoint: UsbEndpoint,
  ) : GnssConnection {
    @Volatile
    private var closed = false

    override fun read(buffer: ByteArray): Int {
      if (closed) return -1
      val n = link.bulkTransfer(inEndpoint, buffer, buffer.size, TIMEOUT_MS)
      if (n >= 0) return n
      // A timeout and an unplug both come back as -1; the device list tells them apart.
      return if (closed || !manager.deviceList.containsKey(device.deviceName)) -1 else 0
    }

    override fun close() {
      if (closed) return
      closed = true
      runCatching { link.releaseInterface(data) }
      control?.let { c -> runCatching { link.releaseInterface(c) } }
      runCatching { link.close() }
    }
  }

  companion object {
    private const val TIMEOUT_MS = 1000
    private const val ACTION_PERMISSION = "org.gratisgis.field.device.gnss.USB_PERMISSION"

    /** Vendor and product id as `vvvv:pppp` in hex: stable across plugs, unlike the system's device name. */
    fun idOf(d: UsbDevice): String = "%04x:%04x".format(d.vendorId, d.productId)

    /** Serial-class devices now plugged in, for the picker. */
    fun attachedReceivers(context: Context): List<ReceiverChoice> {
      val manager = context.getSystemService(Context.USB_SERVICE) as UsbManager
      return manager.deviceList.values
        .filter { d -> (0 until d.interfaceCount).any { d.getInterface(it).interfaceClass == UsbConstants.USB_CLASS_CDC_DATA } }
        .map { ReceiverChoice(LinkKind.USB, idOf(it), it.productName ?: it.deviceName) }
    }

    /** Ask the system to let the app use [choice]; [done] gets the answer. */
    fun requestPermission(context: Context, choice: ReceiverChoice, done: (Boolean) -> Unit) {
      val app = context.applicationContext
      val manager = app.getSystemService(Context.USB_SERVICE) as UsbManager
      val device = manager.deviceList.values.firstOrNull { idOf(it) == choice.address }
      if (device == null) {
        done(false)
        return
      }
      if (manager.hasPermission(device)) {
        done(true)
        return
      }
      val receiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
          app.unregisterReceiver(this)
          done(intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false))
        }
      }
      ContextCompat.registerReceiver(app, receiver, IntentFilter(ACTION_PERMISSION), ContextCompat.RECEIVER_NOT_EXPORTED)
      // The system fills in the answer, so the intent has to be mutable.
      val pending = PendingIntent.getBroadcast(
        app, 0, Intent(ACTION_PERMISSION).setPackage(app.packageName), PendingIntent.FLAG_MUTABLE,
      )
      manager.requestPermission(device, pending)
    }
  }
}
