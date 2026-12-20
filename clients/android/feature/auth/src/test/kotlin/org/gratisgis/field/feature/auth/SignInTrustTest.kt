// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SignInTrustTest {
  private val portal = "https://demo.example.org"
  private val issuer = "https://auth.example.org/realms/gratis-gis"

  @Test
  fun anUnknownPairAsksTheFirstTime() {
    assertTrue(SignInTrust.needsConfirm(portal, issuer, null))
  }

  @Test
  fun thePairSignedInToBeforeDoesNotAsk() {
    assertFalse(SignInTrust.needsConfirm(portal, issuer, issuer))
    assertFalse(SignInTrust.needsConfirm(portal, issuer, "$issuer/"))
  }

  @Test
  fun aChangedIssuerAsksAgain() {
    assertTrue(SignInTrust.needsConfirm(portal, issuer, "https://other.example.org/realms/x"))
  }

  @Test
  fun aSignInServerOnThePortalsOwnHostDoesNotAsk() {
    assertFalse(SignInTrust.needsConfirm(portal, "https://demo.example.org/realms/x", null))
  }
}

class SignInAddressTest {
  @Test
  fun aBareHostGetsHttps() {
    org.junit.Assert.assertEquals("https://portal.example.org", SignInAddress.normalize(" portal.example.org/ "))
    org.junit.Assert.assertEquals("http://10.0.0.5", SignInAddress.normalize("http://10.0.0.5"))
    org.junit.Assert.assertEquals("", SignInAddress.normalize("  "))
  }
}
