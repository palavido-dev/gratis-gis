// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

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
 * "Detected multithreaded access to SnapshotStateObserver"). Giving the rule a standard test dispatcher as its effect
 * context queues effects and runs them on the UI thread when the test waits for idle, as a phone does. (Our Compose
 * version has no v2 rules yet; this is what they do.) A test that checks right after a tap should wait for the thing
 * it checks, not for a fixed time.
 *
 * Each rule gets a dispatcher of its own, never a shared one, because a dispatcher keeps its queue and clock.
 */
@OptIn(ExperimentalCoroutinesApi::class)
fun fieldComposeRule() = createComposeRule(StandardTestDispatcher())

/** The same for tests that start their own activity (see [fieldComposeRule]). */
@OptIn(ExperimentalCoroutinesApi::class)
fun fieldEmptyComposeRule() = createEmptyComposeRule(StandardTestDispatcher())
