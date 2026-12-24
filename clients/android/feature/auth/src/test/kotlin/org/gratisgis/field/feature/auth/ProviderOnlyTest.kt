// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProviderOnlyTest {
  @Test
  fun thePortalsRefusalIsRecognised() {
    val text = "This organization requires signing in through its identity provider. Sign out and sign in again with it."
    assertTrue(ProviderOnly.isRefusal(401, text))
  }

  @Test
  fun otherRefusalsAreNotMistakenForIt() {
    assertFalse(ProviderOnly.isRefusal(401, "Invalid token."))
    assertFalse(ProviderOnly.isRefusal(401, null))
    assertFalse(ProviderOnly.isRefusal(403, "This organization requires signing in through its identity provider."))
  }
}
