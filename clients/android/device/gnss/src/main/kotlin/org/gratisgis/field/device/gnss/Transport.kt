// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

/** How a receiver is attached. The strings are stored, so they never change. */
object LinkKind {
  const val BLUETOOTH = "bluetooth"
  const val USB = "usb"
}

/**
 * A receiver the person picked. [address] is the Bluetooth MAC address,
 * or for USB the device's vendor and product ids as `vvvv:pppp` (the
 * system's device name changes between plugs, the ids do not).
 */
data class ReceiverChoice(val kind: String, val address: String, val name: String, val baudRate: Int = DEFAULT_BAUD) {
  companion object {
    /** The common NMEA default; Bluetooth ignores it. */
    const val DEFAULT_BAUD = 9600
  }
}

/** An open link to a receiver. [read] blocks and returns the byte count, or -1 when the link ended. */
interface GnssConnection : AutoCloseable {
  fun read(buffer: ByteArray): Int
}

interface GnssTransport {
  /** Blocking: connect, or throw with a message a person can read. */
  fun open(choice: ReceiverChoice): GnssConnection
}

/** Where the person's pick is kept between launches. */
interface ReceiverStore {
  var choice: ReceiverChoice?
}
