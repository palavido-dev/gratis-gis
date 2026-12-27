// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.ui.voice.VoiceNoticeAsk
import org.gratisgis.field.ui.voice.startWhenStillOn
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Starting hands-free voice asks for the notification permission the first time, and listening starts whatever the
 * answer. After a no the person is not asked again, and listening does not begin if the session ended while the
 * question was open. The phone's answers are stood in for, so no permission is granted or revoked on the device
 * (revoking one the app holds ends its process, and other tests in the same run grant it).
 */
@RunWith(AndroidJUnit4::class)
class VoiceNoticeTest {

  private var allowed = false
  private var asked = false
  private var questions = 0
  private var started = 0
  private var on = true

  private val gate = VoiceNoticeAsk(
    needed = { !allowed && !asked },
    markAsked = { asked = true },
    launch = { questions++ },
  )

  private fun startVoice() = gate.ask { startWhenStillOn({ on }) { started++ } }

  @Test
  fun theQuestionComesOnceAndListeningStartsAfterANo() {
    startVoice()
    assertEquals("the question is shown", 1, questions)
    assertEquals("nothing starts before the answer", 0, started)
    gate.answered(false) { true }
    assertEquals(1, started)
    startVoice()
    assertEquals("no second question after a no", 1, questions)
    assertEquals(2, started)
  }

  @Test
  fun aDismissedQuestionIsAskedAgainNextTime() {
    startVoice()
    gate.answered(false) { false }
    assertEquals(1, started)
    startVoice()
    assertEquals("a dismissal is not a no", 2, questions)
  }

  @Test
  fun aSessionSwitchedOffAndOnDuringTheQuestionStartsListeningOnce() {
    startVoice()
    on = false
    on = true
    startVoice()
    assertEquals("one question", 1, questions)
    gate.answered(true) { false }
    assertEquals("one start", 1, started)
  }

  @Test
  fun listeningStartsAtOnceWhenTheNoticeIsAllowed() {
    allowed = true
    startVoice()
    assertEquals(0, questions)
    assertEquals(1, started)
  }

  @Test
  fun listeningDoesNotBeginWhenTheSessionEndedDuringTheQuestion() {
    startVoice()
    on = false
    gate.answered(false) { true }
    assertEquals(0, started)
  }
}
