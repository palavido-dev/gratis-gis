// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import java.io.File

/**
 * The few facts a downloaded .pmtiles file states about itself in its fixed 127-byte header: the box it covers and
 * its zoom range. The map uses these when the collection's stored copy of the offline area is missing, so a package
 * that is on the phone still draws.
 */
data class PmtilesHeader(
  /** west, south, east, north. */
  val bbox: List<Double>,
  val minZoom: Int,
  val maxZoom: Int,
) {
  companion object {
    /** Reads the header of a PMTiles v3 file, or null when it is not one, is too short, or states no box. */
    fun read(file: File): PmtilesHeader? =
      runCatching {
        file.inputStream().use { input ->
          val buf = ByteArray(127)
          var got = 0
          while (got < buf.size) {
            val n = input.read(buf, got, buf.size - got)
            if (n < 0) break
            got += n
          }
          buf.copyOf(got)
        }
      }.getOrNull()?.let(::parse)

    fun parse(bytes: ByteArray): PmtilesHeader? {
      if (bytes.size < 118 || bytes[7].toInt() != 3) return null
      if (!bytes.copyOfRange(0, 7).contentEquals("PMTiles".toByteArray())) return null
      fun e7(at: Int): Double {
        val v = (bytes[at].toInt() and 0xff) or
          ((bytes[at + 1].toInt() and 0xff) shl 8) or
          ((bytes[at + 2].toInt() and 0xff) shl 16) or
          ((bytes[at + 3].toInt() and 0xff) shl 24)
        return v / 1e7
      }
      val box = listOf(e7(102), e7(106), e7(110), e7(114))
      // A file that never stated its bounds has them all zero; an inverted or out of range box is as useless.
      if (!(box[0] < box[2] && box[1] < box[3] && box[0] >= -180 && box[2] <= 180 && box[1] >= -90 && box[3] <= 90)) return null
      return PmtilesHeader(box, bytes[100].toInt() and 0xff, bytes[101].toInt() and 0xff)
    }
  }
}
