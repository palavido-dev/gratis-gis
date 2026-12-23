// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VoicePolicyTest {
  @Test
  fun todaysBehaviourIsTheDefault() {
    assertTrue(VoicePolicy.allowed)
    assertFalse(VoicePolicy.onDeviceOnly)
  }
}
