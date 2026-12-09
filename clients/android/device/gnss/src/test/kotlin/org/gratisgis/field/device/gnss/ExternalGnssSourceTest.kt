// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.gratisgis.field.core.location.CompositeLocationSource
import org.gratisgis.field.core.location.ManualLocationSource
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger

/**
 * The whole receiver path on a recorded log: bytes in uneven reads,
 * through the line assembler and the engine's parser, to the position
 * the rest of the app reads. Only the Bluetooth or USB link is faked.
 */
class ExternalGnssSourceTest {

  private val pick = ReceiverChoice(LinkKind.BLUETOOTH, "00:11:22:33:44:55", "Arrow Gold")

  private class MemoryStore(override var choice: ReceiverChoice? = null) : ReceiverStore

  /** Serves [bytes] in [chunk]-byte reads, then holds the link open until closed, like a receiver gone quiet. */
  private class LogConnection(private val bytes: ByteArray, private val chunk: Int) : GnssConnection {
    private var at = 0
    private val closed = CountDownLatch(1)

    override fun read(buffer: ByteArray): Int {
      if (at >= bytes.size) {
        closed.await()
        return -1
      }
      val n = minOf(chunk, bytes.size - at, buffer.size)
      System.arraycopy(bytes, at, buffer, 0, n)
      at += n
      return n
    }

    override fun close() = closed.countDown()
  }

  private fun source(
    transport: (ReceiverChoice) -> GnssTransport,
    store: ReceiverStore = MemoryStore(pick),
    clock: () -> Long = { 50_000L },
  ) = ExternalGnssSource(
    store = store,
    transport = transport,
    decoder = { Fixtures.decoder() },
    elapsedMs = clock,
    wallMs = { Fixtures.WALK_NOW },
    retryDelaysMs = listOf(20L),
  )

  private fun log(name: String, chunk: Int = 61) = object : GnssTransport {
    override fun open(choice: ReceiverChoice): GnssConnection = LogConnection(Fixtures.bytes(name), chunk)
  }

  @Test
  fun `a recorded rtk log becomes the position with the receiver's name`() = runBlocking {
    val s = source({ log("rtk-fixed.nmea") })
    s.start()
    try {
      // The last fix of the log is the one left standing.
      val st = withTimeout(20_000) { s.state.first { it.fix?.fixAtMs == 1_796_292_914_000L } }
      assertEquals(0.02, st.fix!!.accuracyM!!, 1e-6)
      assertEquals(18, st.satellitesUsed)
      assertEquals("Arrow Gold", st.receiver!!.name)
      assertEquals(LinkKind.BLUETOOTH, st.receiver!!.connection)
      assertEquals(4, st.receiver!!.fixType)
      assertEquals(50_000L, st.fix!!.elapsedMs)
      assertTrue(withTimeout(5_000) { s.link.first { it is LinkStatus.Connected && it.hasFix } } is LinkStatus.Connected)
    } finally {
      s.stop()
    }
  }

  @Test
  fun `nothing connects until something watches, and stopping clears the position`() = runBlocking {
    val opens = AtomicInteger()
    val s = source({
      object : GnssTransport {
        override fun open(choice: ReceiverChoice): GnssConnection {
          opens.incrementAndGet()
          return LogConnection(Fixtures.bytes("walk-gps.nmea"), 200)
        }
      }
    })
    assertEquals(LinkStatus.Idle, s.link.value)
    assertEquals(0, opens.get())
    s.start()
    withTimeout(20_000) { s.state.first { it.fix != null } }
    s.stop()
    assertEquals(LinkStatus.Idle, s.link.value)
    assertNull(s.state.value.fix)
  }

  @Test
  fun `a failed link says why and tries again`() = runBlocking {
    val attempts = AtomicInteger()
    val s = source({
      object : GnssTransport {
        override fun open(choice: ReceiverChoice): GnssConnection {
          if (attempts.incrementAndGet() == 1) throw IOException("Bluetooth is off.")
          return LogConnection(Fixtures.bytes("rtk-fixed.nmea"), 500)
        }
      }
    })
    s.start()
    try {
      val failed = withTimeout(20_000) { s.link.first { it is LinkStatus.Failed } } as LinkStatus.Failed
      assertEquals("Bluetooth is off.", failed.message)
      assertEquals(20L, failed.retryInMs)
      withTimeout(20_000) { s.state.first { it.fix != null } }
      assertTrue(attempts.get() >= 2)
    } finally {
      s.stop()
    }
  }

  @Test
  fun `connected but no sky is not a position`() = runBlocking {
    // Only the quality-0 stretch of the signal-loss log.
    val noSky = Fixtures.lines("signal-loss.nmea").filter { it.contains(",0,00,99.99") || it.contains(",V,") }
    val bytes = (noSky.joinToString("\r\n") + "\r\n").toByteArray()
    val s = source({
      object : GnssTransport {
        override fun open(choice: ReceiverChoice): GnssConnection = LogConnection(bytes, 100)
      }
    })
    s.start()
    try {
      withTimeout(20_000) { s.link.first { it is LinkStatus.Connected && !it.hasFix } }
      assertNull(s.state.value.fix)
    } finally {
      s.stop()
    }
  }

  @Test
  fun `choosing a receiver while watching connects, forgetting it disconnects`() = runBlocking {
    val store = MemoryStore(null)
    val s = source({ log("rtk-fixed.nmea") }, store)
    s.start()
    assertEquals(LinkStatus.Idle, s.link.value)
    s.select(pick)
    assertEquals(pick, store.choice)
    withTimeout(20_000) { s.state.first { it.fix != null } }
    s.select(null)
    assertNull(store.choice)
    assertEquals(LinkStatus.Idle, s.link.value)
    assertNull(s.state.value.fix)
    s.stop()
  }

  @Test
  fun `the merged position prefers the receiver and works with location permission off`() = runBlocking {
    val s = source({ log("rtk-fixed.nmea") }, clock = { System.nanoTime() / 1_000_000 })
    val phone = ManualLocationSource(permissionGranted = false, providerEnabled = false, clock = { System.nanoTime() / 1_000_000 })
    val merged = CompositeLocationSource(phone, s)
    merged.start()
    try {
      val st = withTimeout(20_000) { merged.state.first { it.receiver != null } }
      assertTrue(st.permissionGranted)
      assertNotNull(st.fix)
      assertEquals(0.02, st.fix!!.accuracyM!!, 1e-6)
    } finally {
      merged.stop()
    }
  }
}

class CompositeHoldTest {
  @Test
  fun `a hold survives a screen that stops twice`() {
    val phone = ManualLocationSource(clock = { 0L })
    val other = ManualLocationSource(clock = { 0L })
    val merged = CompositeLocationSource(phone, other)
    merged.start()
    val hold = merged.hold()
    merged.stop()
    merged.stop()
    assertTrue(phone.started)
    hold.close()
    assertTrue(!phone.started)
    assertTrue(!other.started)
  }
}
