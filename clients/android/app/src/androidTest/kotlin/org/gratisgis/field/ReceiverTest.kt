// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.printToString
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.device.gnss.GnssConnection
import org.gratisgis.field.device.gnss.GnssTransport
import org.gratisgis.field.device.gnss.LinkKind
import org.gratisgis.field.device.gnss.ReceiverChoice
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch

/**
 * An external receiver (G1) end to end on the emulator: recorded NMEA
 * comes in over a fake link, goes through the engine's parser, and shows
 * on the Map tab's GPS banner and on the Location screen (design 1k).
 * No real Bluetooth or USB is involved, so this proves the app side only.
 */
@RunWith(AndroidJUnit4::class)
class ReceiverTest {

  @get:Rule
  val compose = fieldEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()

  @After
  fun tearDown() {
    scenario?.close()
    app.connectivity.setOverride(null)
    app.gnssReceiver.select(null)
    app.useGnssTransport(null)
  }

  private fun waitFor(timeoutMs: Long = 45_000, what: String, condition: () -> Boolean) {
    val deadline = System.currentTimeMillis() + timeoutMs
    while (System.currentTimeMillis() < deadline) {
      compose.fieldSettle()
      if (condition()) return
      Thread.sleep(250)
    }
    throw AssertionError("Timed out waiting for $what")
  }

  private fun waitForTag(tag: String) = waitFor(what = "tag $tag") {
    compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()
  }

  /** Every root of the screen printed, not one: a dialog or popup on top is a second root, and asking for the root then fails and hides the reason. */
  private fun everyRoot(): String {
    val roots = compose.onAllNodes(isRoot(), useUnmergedTree = true)
    val count = roots.fetchSemanticsNodes().size
    return "roots=$count\n" + (0 until count).joinToString("\n--- root ---\n") { i ->
      runCatching { roots[i].printToString(maxDepth = 40) }.getOrElse { "unreadable: ${it.message}" }
    }
  }

  private fun sentence(body: String): String {
    var sum = 0
    for (c in body) sum = sum xor c.code
    return "$" + body + "*" + "%02X".format(sum) + "\r\n"
  }

  /** A few seconds of RTK-fixed NMEA with receiver error estimates, then silence. */
  private val rtkBytes: ByteArray = buildString {
    for (s in 0 until 5) {
      val t = "10150$s.00"
      append(sentence("GNGSA,A,3,01,02,03,04,05,06,07,08,,,,,1.20,0.70,0.95"))
      append(sentence("GNGST,$t,0.5,0.02,0.01,45.0,0.012,0.016,0.030"))
      append(sentence("GNRMC,$t,A,3826.97646,N,07852.13361,W,0.060,90.0,031226,,,R"))
      append(sentence("GNGGA,$t,3826.97646,N,07852.13361,W,4,18,0.70,310.50,M,-32.10,M,1.0,0042"))
    }
  }.toByteArray()

  private val link = object : GnssTransport {
    override fun open(choice: ReceiverChoice): GnssConnection = object : GnssConnection {
      private var at = 0
      private val closed = CountDownLatch(1)
      override fun read(buffer: ByteArray): Int {
        if (at < rtkBytes.size) {
          val n = minOf(buffer.size, rtkBytes.size - at)
          System.arraycopy(rtkBytes, at, buffer, 0, n)
          at += n
          return n
        }
        closed.await()
        return -1
      }
      override fun close() = closed.countDown()
    }
  }

  @Test
  fun aReceiverShowsOnTheBannerAndTheLocationScreen() {
    FixtureSession.install(signedIn = true)
    app.connectivity.setOverride(true)
    app.useGnssTransport { link }
    app.gnssReceiver.select(ReceiverChoice(LinkKind.BLUETOOTH, "00:11:22:33:44:55", "Arrow Gold"))
    scenario = ActivityScenario.launch(MainActivity::class.java)
    waitFor(what = "the fixture collection") {
      compose.onAllNodesWithText(FixtureSession.portal.collectionTitle).fetchSemanticsNodes().isNotEmpty()
    }
    // Nothing is downloaded, so online the row opens the map, drawn live.
    compose.onNodeWithText(FixtureSession.portal.collectionTitle).performClick()
    waitForTag("capture.gps_banner")
    try {
      waitFor(what = "the receiver's name on the banner") {
        try {
          compose.onNodeWithTag("capture.gps_banner").assertTextContains("Arrow Gold", substring = true)
          true
        } catch (_: AssertionError) {
          false
        }
      }
    } catch (e: AssertionError) {
      // The CI log is all there is to go on: say what the app thought.
      val tree = everyRoot()
      throw AssertionError("${e.message}\nlink=${app.gnssReceiver.link.value}\nstate=${app.locationSource.state.value}\n$tree", e)
    }
    compose.onNodeWithTag("capture.gps_banner").assertTextContains("0.02", substring = true)

    compose.onNodeWithTag("capture.gps_banner").performClick()
    waitForTag("instruments.screen")
    try {
      waitFor(what = "the receiver card") {
        try {
          compose.onNodeWithTag("instruments.receiver_summary").assertTextContains("RTK fixed", substring = true)
          true
        } catch (_: AssertionError) {
          false
        }
      }
      compose.onNodeWithTag("instruments.receiver_name").assertTextContains("Arrow Gold")
      compose.onNodeWithTag("instruments.receiver_summary").assertTextContains("18 satellites", substring = true)
    } catch (e: AssertionError) {
      // The CI log is all there is to go on: say what the app thought.
      val tree = everyRoot()
      throw AssertionError(
        "${e.message}\nlink=${app.gnssReceiver.link.value}\nstate=${app.locationSource.state.value}\n$tree",
        e,
      )
    } finally {
      compose.fieldSettle()
      Screenshots.captureScreen("1k-location-instruments")
    }
  }
}
