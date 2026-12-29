// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class PortalInfoVersionTest {
  private fun info(version: String, issuer: String) =
    PortalInfo("Portal", version, PortalInfo.Api("https://portal.example/api"), PortalInfo.Auth("oidc", issuer, "corp"))

  @Test
  fun aFreshReadChangesOnlyTheVersion() {
    val stored = info("2.6.0", "https://auth.example/realms/a")
    val fresh = info("2.7.1", "https://other.example/realms/b")
    val merged = stored.withVersionOf(fresh)
    assertEquals("2.7.1", merged.version)
    assertEquals("the sign-in server stays what was confirmed at sign-in", "https://auth.example/realms/a", merged.auth.issuer)
    assertEquals("corp", merged.auth.providerOnly)
  }

  @Test
  fun anUnchangedVersionLeavesTheStoredInfoAlone() {
    val stored = info("2.7.0", "https://auth.example/realms/a")
    assertSame(stored, stored.withVersionOf(info("2.7.0", "https://auth.example/realms/a")))
  }
}
