// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.os.Looper
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Pins what [fieldComposeRule] and [fieldSettle] are for: a screen effect that waits on background work must carry
 * on on the main thread, as it does on a phone, and must have run by the time one settle returns. Without the
 * standard test dispatcher the effect resumes on the background thread (the two off-thread crashes in emulator
 * runs); without the clock step in the settle it can still be waiting in the queue when a test checks, so a check
 * that something is absent could pass too early.
 */
@RunWith(AndroidJUnit4::class)
class EffectThreadTest {
  @get:Rule val compose = fieldComposeRule()

  @Test
  fun anEffectResumesOnTheMainThreadAndHasRunAfterOneSettle() {
    var finished by mutableStateOf(false)
    var resumedOnMain by mutableStateOf(false)
    compose.setContent {
      LaunchedEffect(Unit) {
        withContext(Dispatchers.IO) { /* background work */ }
        resumedOnMain = Looper.getMainLooper().thread === Thread.currentThread()
        finished = true
      }
    }
    compose.fieldSettle()
    assertTrue("the effect had not run after one settle", finished)
    assertEquals("the effect carried on off the main thread", true, resumedOnMain)
  }
}
