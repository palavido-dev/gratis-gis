// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ManagedConfigTest {
  private fun parse(vararg pairs: Pair<String, Any?>) = ManagedConfig.parse(mapOf(*pairs)::get)

  @Test
  fun nothingPushedMeansNoManagedConfig() {
    assertEquals(ManagedConfig.NONE, parse())
    assertFalse(parse().locked)
  }

  @Test
  fun anAddressWithoutSchemeBecomesHttps() {
    val c = parse("portal_url" to "gis.example.org/")
    assertEquals("https://gis.example.org", c.portalUrl)
    assertFalse(c.locked)
  }

  @Test
  fun theLockNeedsAnAddress() {
    assertFalse(parse("lock_portal_url" to true).locked)
    assertTrue(parse("portal_url" to "https://gis.example.org", "lock_portal_url" to true).locked)
  }

  @Test
  fun aLockSentAsTextStillCounts() {
    assertTrue(parse("portal_url" to "https://gis.example.org", "lock_portal_url" to "TRUE").locked)
    assertFalse(parse("portal_url" to "https://gis.example.org", "lock_portal_url" to "no").locked)
  }

  @Test
  fun anUnusableAddressIsIgnored() {
    assertNull(parse("portal_url" to "http://gis.example.org").portalUrl)
    assertNull(parse("portal_url" to "   ").portalUrl)
    assertNull(parse("portal_url" to 42).portalUrl)
    assertFalse(parse("portal_url" to "http://gis.example.org", "lock_portal_url" to true).locked)
  }

  @Test
  fun plainHttpIsIgnoredEvenOnAPrivateNetwork() {
    assertNull(parse("portal_url" to "http://10.1.2.3").portalUrl)
    assertNull(parse("portal_url" to "http://portal.local").portalUrl)
    assertNull(parse("portal_url" to "http://localhost:3000").portalUrl)
    assertFalse(parse("portal_url" to "http://10.1.2.3", "lock_portal_url" to true).locked)
  }

  @Test
  fun managedPortalMatchIgnoresCaseAndSlash() {
    val c = parse("portal_url" to "https://Gis.Example.org/")
    assertTrue(c.isManagedPortal("https://gis.example.org"))
    assertTrue(c.isManagedPortal("gis.example.org/"))
    assertFalse(c.isManagedPortal("https://other.example.org"))
  }

  @Test
  fun clearingNeedsAManagedAddressAndIsOffByDefault() {
    assertFalse(parse("portal_url" to "https://gis.example.org").clearsOnRevoke)
    assertFalse(parse("clear_on_revoke" to true).clearsOnRevoke)
    assertTrue(parse("portal_url" to "https://gis.example.org", "clear_on_revoke" to true).clearsOnRevoke)
    assertFalse(parse("portal_url" to "https://gis.example.org", "clear_on_revoke" to true).clearsUnsent)
    assertFalse("unsent work is never cleared on its own", parse("portal_url" to "https://gis.example.org", "clear_unsent_on_revoke" to true).clearsUnsent)
    assertTrue(parse("portal_url" to "https://gis.example.org", "clear_on_revoke" to true, "clear_unsent_on_revoke" to "true").clearsUnsent)
  }
}
