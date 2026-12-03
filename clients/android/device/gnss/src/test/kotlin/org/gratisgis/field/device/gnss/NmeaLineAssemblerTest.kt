// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class NmeaLineAssemblerTest {
  private fun b(s: String) = s.toByteArray(Charsets.ISO_8859_1)

  @Test
  fun `splits on LF and CRLF and drops empty lines`() {
    val a = NmeaLineAssembler()
    assertEquals(listOf("\$A", "\$B", "\$C"), a.feed(b("\$A\r\n\$B\n\r\n\$C\r\n")))
  }

  @Test
  fun `a line cut across reads is joined`() {
    val a = NmeaLineAssembler()
    assertEquals(emptyList<String>(), a.feed(b("\$GNGGA,1017")))
    assertEquals(listOf("\$GNGGA,101700.00,1*00"), a.feed(b("00.00,1*00\r\n\$GN")))
    assertEquals(listOf("\$GNRMC,x"), a.feed(b("RMC,x\n")))
  }

  @Test
  fun `only the filled part of the buffer counts`() {
    val a = NmeaLineAssembler()
    val buffer = b("\$A\n\$B\nSTALE")
    assertEquals(listOf("\$A"), a.feed(buffer, 3))
  }

  @Test
  fun `binary noise without a line break cannot grow without bound`() {
    val a = NmeaLineAssembler(maxPendingChars = 100)
    repeat(50) { a.feed(ByteArray(64) { 0xB5.toByte() }) }
    // It still reads the next real line.
    assertEquals(listOf("\$OK*00"), a.feed(b("\n\$OK*00\n")).takeLast(1))
  }

  @Test
  fun `the walk log is read whole in uneven pieces`() {
    val bytes = Fixtures.bytes("walk-gps.nmea")
    val a = NmeaLineAssembler()
    val lines = ArrayList<String>()
    var i = 0
    var step = 1
    while (i < bytes.size) {
      val n = minOf(step, bytes.size - i)
      lines += a.feed(bytes.copyOfRange(i, i + n))
      i += n
      step = step % 97 + 13
    }
    assertEquals(Fixtures.lines("walk-gps.nmea").filter { it.isNotEmpty() }, lines)
    assertTrue(lines.first().startsWith("\$GNGSA"))
  }
}
