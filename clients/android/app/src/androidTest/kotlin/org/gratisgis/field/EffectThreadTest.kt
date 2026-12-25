// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.os.Looper
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.withContext
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * A background dispatcher that says when the work it ran has been handed back. When the work inside `withContext`
 * ends, the coroutine's continuation is queued on the effect's own dispatcher as part of finishing that same block,
 * so once the block has returned the effect is already waiting in the queue. A latch released inside the work would
 * leave a gap before that; this one cannot.
 */
private class HandedBackDispatcher : CoroutineDispatcher() {
  private val executor = Executors.newSingleThreadExecutor()
  val handedBack = CountDownLatch(1)

  override fun dispatch(context: CoroutineContext, block: Runnable) {
    executor.execute {
      block.run()
      handedBack.countDown()
    }
  }

  fun close() = executor.shutdown()
}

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
    val background = HandedBackDispatcher()
    var finished by mutableStateOf(false)
    var resumedOnMain by mutableStateOf(false)
    try {
      compose.setContent {
        LaunchedEffect(Unit) {
          withContext(background) { /* background work */ }
          resumedOnMain = Looper.getMainLooper().thread === Thread.currentThread()
          finished = true
        }
      }
      // Let the effect start (a standard dispatcher queues even its first step), wait for the background work to be
      // handed back (only then is the rest of the effect queued), and then one settle must be enough.
      compose.fieldSettle()
      assertTrue("the background work never finished", background.handedBack.await(30, TimeUnit.SECONDS))
      compose.fieldSettle()
      assertTrue("the effect had not run after one settle", finished)
      assertEquals("the effect carried on off the main thread", true, resumedOnMain)
    } finally {
      background.close()
    }
  }
}
