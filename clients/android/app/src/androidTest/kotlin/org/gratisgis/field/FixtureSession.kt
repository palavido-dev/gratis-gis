// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.core.testing.FixtureTokens
import org.gratisgis.field.feature.auth.InMemoryTokenStore
import org.gratisgis.field.feature.auth.PendingSignIn

/**
 * Points the running app at the recorded portal from :core:testing.
 * Call [install] before launching MainActivity. Everything the app
 * stored on the device is cleared first, so tests do not leak into
 * each other.
 */
object FixtureSession {
  /** The one portal every emulator test talks to; [install] resets it. */
  val portal = FixturePortal()

  /**
   * @param signedIn start with a live session (the usual case). When
   *   false the session is empty and a sign-in is pending with state
   *   [PENDING_STATE], so a test can deliver the redirect.
   * @param backgroundDrain let the app's WorkManager drain send queued rows.
   */
  fun install(signedIn: Boolean = true, backgroundDrain: Boolean = false): InMemoryTokenStore {
    val app = ApplicationProvider.getApplicationContext<FieldApplication>()
    // Off by default so a test that looks at the queue is not racing the
    // background worker; the Outbox tests pass true.
    app.backgroundDrainEnabled = backgroundDrain
    // The previous test's form may still be saving its draft as it is torn down: let it land, then clear it away.
    runBlocking(Dispatchers.IO) { org.gratisgis.field.ui.formcapture.TearDownWrites.settle() }
    runBlocking(Dispatchers.IO) { app.db.clearAllTables() }
    // The map reopens each collection at the view last left in it; the fixture collections reuse ids with
    // different data, so every test starts with no remembered view and frames its own data.
    org.gratisgis.field.feature.map.PrefsCameraMemory(app).clearAll()
    // A line or polygon left half placed by an earlier test is kept in a file, not in the database. The next test's launch
    // would offer to resume it, and that prompt blocks placing a new point.
    java.io.File(app.filesDir, "placing-checkpoint.json").delete()
    java.io.File(app.filesDir, "placing-checkpoint.json.tmp").delete()
    // A test that sets the font size puts it back itself, but not if the process died first: every test starts at normal size.
    androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().uiAutomation
      .executeShellCommand("settings put system font_scale 1.0").close()
    portal.reset()
    val store = InMemoryTokenStore()
    if (signedIn) {
      store.save(FixtureTokens.tokenSet(portal.issuer))
    } else {
      store.savePending(PendingSignIn(verifier = PENDING_VERIFIER, state = PENDING_STATE, issuer = portal.issuer))
    }
    app.useTestPortal(
      portalUrl = portal.baseUrl,
      portalInfoJson = portal.portalInfoJson(),
      tokenStore = store,
      engineFactory = portal::engine,
    )
    return store
  }

  const val PENDING_STATE = "fixture-state-1"
  const val PENDING_VERIFIER = "fixture-verifier-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
}
