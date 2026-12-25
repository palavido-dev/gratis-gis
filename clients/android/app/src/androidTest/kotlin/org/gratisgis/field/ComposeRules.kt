// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher

/**
 * The one place every test gets its Compose rule from.
 *
 * Compose's older (v1) test rules run screen effects on an unconfined test dispatcher, so an effect that waited on
 * background work carried on along that background thread. On a phone it comes back to the main thread. That showed
 * up as two off-thread crashes in emulator runs (MapLibre "Source interactions should happen on the UI thread" and
 * "Detected multithreaded access to SnapshotStateObserver").
 *
 * Giving the rule a standard test dispatcher as its effect context makes an effect that resumes after background
 * work wait in a queue, and the queue runs on the UI thread when the test clock steps. Our Compose version
 * (ui-test-junit4 1.10.6) has no v2 rules, and a v1 rule does not run that queue by itself: waitForIdle() alone
 * reports idle with effects still waiting, so a check that something is absent could pass before the effect that
 * would break it has run. Use [fieldSettle] instead of waitForIdle(); it steps the clock to run the queue.
 *
 * Each rule gets a dispatcher of its own, never a shared one, because a dispatcher keeps its queue and clock.
 */
@OptIn(ExperimentalCoroutinesApi::class)
fun fieldComposeRule() = createComposeRule(StandardTestDispatcher())

/** The same for tests that start their own activity (see [fieldComposeRule]). */
@OptIn(ExperimentalCoroutinesApi::class)
fun fieldEmptyComposeRule() = createEmptyComposeRule(StandardTestDispatcher())

/** How many times [fieldSettle] drains the queue and waits again. Effects that start more effects need more than one. */
private const val SETTLE_PASSES = 4

/**
 * Wait until Compose is idle AND the effects waiting in the rule's queue have run. After waitForIdle(), step the
 * clock by nothing (which runs what is due, on the UI thread) and wait again, a few times, so an effect that starts
 * another is covered. Called on the main thread the clock cannot be stepped, so it only waits (the same rule as
 * [FieldFlow]'s clock step).
 */
fun ComposeTestRule.fieldSettle() {
  repeat(SETTLE_PASSES) {
    waitForIdle()
    if (android.os.Looper.myLooper() != android.os.Looper.getMainLooper()) mainClock.advanceTimeBy(0)
  }
  waitForIdle()
}
