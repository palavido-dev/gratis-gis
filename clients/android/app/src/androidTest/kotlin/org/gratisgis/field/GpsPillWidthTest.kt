// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.core.location.GpsBanner
import org.gratisgis.field.core.location.GpsBand
import org.gratisgis.field.core.location.ReceiverInfo
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.capture.GpsPill
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** With an external receiver the pill must still show the accuracy and band when the name is long: only the name is cut. */
@RunWith(AndroidJUnit4::class)
class GpsPillWidthTest {

  @get:Rule
  val compose = createComposeRule()

  @Test
  fun aLongReceiverNameIsTheOnlyPartThatIsCut() {
    val banner = GpsBanner.Accuracy(
      metres = 0.02,
      band = GpsBand.Excellent,
      satellitesUsed = 22,
      satellitesInView = 30,
      receiver = ReceiverInfo(name = "Bad Elf GNSS Surveyor 1234 Pro Max", connection = "bluetooth"),
    )
    compose.setContent {
      GratisGISFieldTheme {
        // A 360dp phone, with the pill's 72dp clearance each side.
        Box(Modifier.width(360.dp)) {
          GpsPill(banner = banner, onClick = {}, modifier = Modifier.padding(horizontal = 72.dp))
        }
      }
    }
    val pill = compose.onNodeWithTag("capture.gps_banner")
    pill.assertIsDisplayed()
    val bounds = pill.getBoundsInRoot()
    assertTrue("the pill stays within its clearance: ${bounds.right - bounds.left}", bounds.right - bounds.left <= 216.dp)
    val text = pill.fetchSemanticsNode().config.getOrNull(SemanticsProperties.Text)
      ?.joinToString { it.text }.orEmpty()
    assertTrue("accuracy comes first: $text", text.startsWith("±0.02 m"))
    assertTrue("the band word follows: $text", text.contains("Excellent"))
    Screenshots.captureScreen("gps-pill-long-receiver-name")
  }
}
