// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SignInTrustTest {
  private val portal = "https://demo.example.org"
  private val issuer = "https://auth.example.org/realms/gratis-gis"
  private val api = "https://demo.example.org/api"

  @Test
  fun anUnknownPairAsksTheFirstTime() {
    assertTrue(SignInTrust.needsConfirm(portal, issuer, api, null))
  }

  @Test
  fun thePairSignedInToBeforeDoesNotAsk() {
    val fp = SignInTrust.fingerprint(issuer, api)
    assertFalse(SignInTrust.needsConfirm(portal, issuer, api, fp))
    assertFalse(SignInTrust.needsConfirm(portal, "$issuer/", "$api/", fp))
  }

  @Test
  fun aChangedIssuerOrApiAsksAgain() {
    val fp = SignInTrust.fingerprint(issuer, api)
    assertTrue(SignInTrust.needsConfirm(portal, "https://other.example.org/realms/x", api, fp))
    assertTrue(SignInTrust.needsConfirm(portal, issuer, "https://elsewhere.example.org/api", fp))
  }

  @Test
  fun everythingOnThePortalsOwnHostDoesNotAsk() {
    assertFalse(SignInTrust.needsConfirm(portal, "https://demo.example.org/realms/x", api, null))
  }

  @Test
  fun aPortalFromALinkThePhoneHasNeverSignedInToAsksOnceEvenOnItsOwnHost() {
    val own = "https://demo.example.org/realms/x"
    assertTrue(SignInTrust.needsConfirm(portal, own, api, null, fromLink = true))
    // Typed by the person, or used before: no extra step.
    assertFalse(SignInTrust.needsConfirm(portal, own, api, null, fromLink = false))
    assertFalse(SignInTrust.needsConfirm(portal, own, api, SignInTrust.fingerprint(own, api), fromLink = true))
  }

  @Test
  fun anApiOnAnotherHostAsksEvenWhenTheIssuerIsOnThePortalHost() {
    assertTrue(SignInTrust.needsConfirm(portal, "https://demo.example.org/realms/x", "https://elsewhere.example.org/api", null))
  }

  @Test
  fun aLookAlikeHostIsShownInAscii() {
    assertEquals("xn--pypal-4ve.example", SignInTrust.host("https://p\u0430ypal.example/x"))
  }

  @Test
  fun endpointsMustBeOnTheIssuersOrigin() {
    assertTrue(SignInTrust.sameOrigin(issuer, "https://auth.example.org/realms/gratis-gis/protocol/openid-connect/auth"))
    assertTrue(SignInTrust.sameOrigin("https://auth.example.org:443/x", "https://auth.example.org/y"))
    assertFalse(SignInTrust.sameOrigin(issuer, "https://real-keycloak.example.com/realms/x/auth"))
    assertFalse(SignInTrust.sameOrigin(issuer, "http://auth.example.org/realms/x/auth"))
    assertFalse(SignInTrust.sameOrigin(issuer, "https://auth.example.org:8443/realms/x/auth"))
  }
}

class SignInAddressTest {
  @Test
  fun aBareHostGetsHttps() {
    assertEquals("https://portal.example.org", SignInAddress.normalize(" portal.example.org/ "))
    assertEquals("http://10.0.0.5", SignInAddress.normalize("http://10.0.0.5"))
    assertEquals("", SignInAddress.normalize("  "))
  }

  @Test
  fun onlyHttpsIsAllowed() {
    assertTrue(SignInAddress.isAllowed("https://portal.example.org"))
    assertFalse(SignInAddress.isAllowed("http://10.0.0.5:3000"))
    assertFalse(SignInAddress.isAllowed("http://192.168.1.4"))
    assertFalse(SignInAddress.isAllowed("http://localhost:8080"))
    assertFalse(SignInAddress.isAllowed("http://portal.example.org"))
    assertFalse(SignInAddress.isAllowed("ftp://portal.example.org"))
  }

  @Test
  fun textWithASpaceOrNoHostIsNotAnAddress() {
    assertFalse(SignInAddress.looksLikeAddress(SignInAddress.normalize("not a url")))
    assertFalse(SignInAddress.looksLikeAddress("https://"))
    assertFalse(SignInAddress.looksLikeAddress("https://:8080"))
    assertTrue(SignInAddress.looksLikeAddress(SignInAddress.normalize("nosuchportal.example.org")))
    assertTrue(SignInAddress.looksLikeAddress("http://10.0.0.5:3000"))
    assertTrue(SignInAddress.looksLikeAddress("https://portal.example.org/path"))
  }
}
