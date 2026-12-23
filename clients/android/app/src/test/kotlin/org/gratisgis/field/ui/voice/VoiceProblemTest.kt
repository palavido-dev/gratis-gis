// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.voice

import org.gratisgis.field.feature.forms.voice.SpeechStatus
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Starting hands-free voice points never ends in silence: whatever stops the microphone is told to the person. */
class VoiceProblemTest {
  @Test
  fun everyStatusThatMeansTheMicrophoneCannotListenHasAMessage() {
    assertEquals(VoiceProblem.NoPermission, VoiceProblem.from(SpeechStatus.NoPermission))
    assertEquals(VoiceProblem.Unavailable, VoiceProblem.from(SpeechStatus.Unavailable))
    assertEquals(VoiceProblem.NoLanguagePack, VoiceProblem.from(SpeechStatus.NoLanguagePack))
    // No signal and no offline pack: the loop stops after three network errors, and that is said, not left silent.
    assertEquals(VoiceProblem.NeedsSignal, VoiceProblem.from(SpeechStatus.NeedsSignal))
  }

  @Test
  fun aMicrophoneThatIsListeningIsNotAProblem() {
    for (s in listOf(SpeechStatus.Listening, SpeechStatus.Hearing, SpeechStatus.Working, null)) {
      assertNull("$s is not a stop", VoiceProblem.from(s))
    }
  }

  @Test
  fun onlyAMissingPermissionSendsThePersonToSettings() {
    assertTrue(VoiceProblem.NoPermission.opensSettings)
    for (p in VoiceProblem.entries - VoiceProblem.NoPermission) assertFalse("$p", p.opensSettings)
  }
}
