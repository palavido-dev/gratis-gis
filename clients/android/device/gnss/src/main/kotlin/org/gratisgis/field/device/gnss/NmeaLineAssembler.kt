// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

/**
 * Turns the bytes a receiver sends into NMEA lines. A read from a
 * Bluetooth or USB port can end anywhere, so the tail of one read is
 * kept for the next. Line ends can be `\n` or `\r\n`; empty lines are
 * dropped. Bytes are read as ISO 8859-1, which cannot fail on binary
 * garbage (some receivers also speak UBX binary on the same port; those
 * bytes become junk lines the parser ignores).
 */
class NmeaLineAssembler(private val maxPendingChars: Int = MAX_PENDING) {

  private val pending = StringBuilder()

  /** Feed [length] bytes of [bytes]; returns the complete lines they finished, in order. */
  fun feed(bytes: ByteArray, length: Int = bytes.size): List<String> {
    require(length in 0..bytes.size) { "length $length outside 0..${bytes.size}" }
    if (length == 0) return emptyList()
    for (i in 0 until length) pending.append((bytes[i].toInt() and 0xFF).toChar())
    val lines = ArrayList<String>()
    var start = 0
    while (true) {
      val nl = pending.indexOf("\n", start)
      if (nl == -1) break
      val line = pending.substring(start, nl).trim()
      if (line.isNotEmpty()) lines += line
      start = nl + 1
    }
    if (start > 0) pending.delete(0, start)
    // A port that never sends a line break would grow this forever.
    if (pending.length > maxPendingChars) pending.delete(0, pending.length - maxPendingChars / 4)
    return lines
  }

  fun reset() {
    pending.setLength(0)
  }

  companion object {
    const val MAX_PENDING = 16_384
  }
}
