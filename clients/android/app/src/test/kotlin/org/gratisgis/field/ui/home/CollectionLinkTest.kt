// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CollectionLinkTest {
  private val id = "3f2b8c1e-9d4a-4e6b-8a1c-0f5d7e2b9a34"

  @Test fun readsTheAppLinkTheLandingPageMakes() {
    val link = CollectionLink.parse("gratisgis://open?portal=https%3A%2F%2Fmaps.example.org&collection=$id")
    assertEquals(CollectionLink("https://maps.example.org", id), link)
  }

  @Test fun readsTheWebLinkInTheQrCode() {
    assertEquals(CollectionLink("https://maps.example.org", id), CollectionLink.parse("https://Maps.Example.org/open-in-app/$id"))
    assertEquals(CollectionLink("https://maps.example.org:8443", id), CollectionLink.parse("https://maps.example.org:8443/open-in-app/$id/"))
  }

  @Test fun refusesAPlainHttpPortal() {
    assertNull(CollectionLink.parse("gratisgis://open?portal=http%3A%2F%2Fmaps.example.org&collection=$id"))
    assertNull(CollectionLink.parse("http://maps.example.org/open-in-app/$id"))
  }

  @Test fun refusesAnythingThatIsNotACollectionId() {
    assertNull(CollectionLink.parse("gratisgis://open?portal=https%3A%2F%2Fm.example.org&collection=..%2Fadmin"))
    assertNull(CollectionLink.parse("https://m.example.org/open-in-app/not-an-id"))
    assertNull(CollectionLink.parse("https://m.example.org/other/$id"))
  }

  @Test fun refusesTheSignInRedirectAndGarbage() {
    assertNull(CollectionLink.parse("gratisgis://auth-callback?code=1&state=2"))
    assertNull(CollectionLink.parse(null))
    assertNull(CollectionLink.parse("   "))
    assertNull(CollectionLink.parse("not a url at all"))
  }

  @Test fun refusesUserInfoTricks() {
    assertNull(CollectionLink.parse("gratisgis://open?portal=https%3A%2F%2Fgood.org%40evil.org&collection=$id"))
  }

  @Test fun comparesPortalsLoosely() {
    assertTrue(CollectionLink.samePortal("https://Maps.example.org/", "https://maps.example.org"))
    assertFalse(CollectionLink.samePortal("https://maps.example.org", "https://other.example.org"))
    assertFalse(CollectionLink.samePortal("", "https://maps.example.org"))
  }
}
