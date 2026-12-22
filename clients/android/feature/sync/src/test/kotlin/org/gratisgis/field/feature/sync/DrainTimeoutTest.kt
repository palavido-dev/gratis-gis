// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class DrainTimeoutTest {
  @Test
  fun `work that finishes returns its value`() = runTest {
    val v = withIdleTimeout(1_000, 100, { testScheduler.currentTime }) { 42 }
    assertEquals(42, v)
  }

  @Test
  fun `work that stops moving is cut off`() = runTest {
    var thrown = false
    try {
      withIdleTimeout(1_000, 100, { testScheduler.currentTime }) { delay(60_000) }
    } catch (_: DrainTimedOut) {
      thrown = true
    }
    assertTrue(thrown)
  }

  @Test
  fun `a slow pass that keeps touching is left alone`() = runTest {
    val v = withIdleTimeout(1_000, 100, { testScheduler.currentTime }) { progress ->
      repeat(10) {
        delay(800)
        progress.touch()
      }
      "done"
    }
    assertEquals("done", v)
  }
}
