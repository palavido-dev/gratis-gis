// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Words said after "point" go to the form that point opens, and to no other. */
class CarriedWordsTest {
  @Test
  fun theFormTheirPointOpensTakesThemOnce() {
    val words = CarriedWords().apply { text = "cover forty" }
    words.handedToForm(byVoice = true)
    assertEquals("cover forty", words.takeForForm())
    assertNull(words.takeForForm())
  }

  @Test
  fun aCancelledPointsWordsAreNotTakenByAFormOpenedByHand() {
    val words = CarriedWords().apply { text = "cover forty" }
    assertNull(words.takeForForm())
    assertFalse(words.ready)
    assertEquals("cover forty", words.text)
  }

  @Test
  fun aNewPointReplacesWordsAndStartsNotReady() {
    val words = CarriedWords().apply { text = "cover forty" }
    words.handedToForm(byVoice = true)
    words.text = "height two"
    assertFalse(words.ready)
    assertNull(words.takeForForm())
  }

  @Test
  fun aFormClosedWithoutTakingReadyWordsDropsThem() {
    val words = CarriedWords().apply { text = "cover forty" }
    words.handedToForm(byVoice = true)
    words.formClosed()
    assertNull(words.text)
    assertNull(words.takeForForm())
  }

  @Test
  fun wordsWaitingForTheNextPointSurviveTheFormClosing() {
    // "next point, cover forty" said inside a form: the form saved and closed, and the words wait for the next point.
    val words = CarriedWords().apply { text = "cover forty" }
    words.formClosed()
    assertEquals("cover forty", words.text)
    words.handedToForm(byVoice = true)
    assertTrue(words.ready)
  }

  @Test
  fun aPointPlacedByHandTakesNoWords() {
    // "point, cover forty", cancelled; then a point placed by hand: its form must not get the cancelled point's words.
    val words = CarriedWords().apply { text = "cover forty" }
    words.handedToForm(byVoice = false)
    assertFalse(words.ready)
    assertNull(words.takeForForm())
  }
}
