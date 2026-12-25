// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule

/**
 * The one place every test gets its Compose rule from.
 *
 * Compose's older (v1) test rules run screen effects on an unconfined test dispatcher, so an effect that waited on
 * background work carried on along that background thread. On a phone it comes back to the main thread. That showed
 * up as two off-thread crashes in emulator runs (MapLibre "Source interactions should happen on the UI thread" and
 * "Detected multithreaded access to SnapshotStateObserver"). The v2 rules queue effects on a standard test
 * dispatcher and run them on the UI thread when the test waits for idle, as a phone does. A test that checks right
 * after a tap should wait for the thing it checks, not for a fixed time.
 */
fun fieldComposeRule() = createComposeRule()

/** The same for tests that start their own activity (see [fieldComposeRule]). */
fun fieldEmptyComposeRule() = createEmptyComposeRule()
