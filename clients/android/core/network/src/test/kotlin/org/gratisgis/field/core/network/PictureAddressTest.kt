// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import java.util.Base64
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PictureAddressTest {
  private val api = "https://portal.example/api"
  private fun classify(a: String?, max: Long = 1000) = PictureAddress.classify(a, api, max)

  @Test
  fun anHttpsPictureOnAnotherHostIsFetchedWithoutCredentials() {
    val s = classify("https://images.example/cat.jpg") as PictureSource.Plain
    assertEquals("https://images.example/cat.jpg", s.url)
  }

  @Test
  fun anAddressUnderThePortalsApiIsFetchedWithTheSignedInClient() {
    assertTrue(classify("https://portal.example/api/files/cat.jpg") is PictureSource.Portal)
    assertTrue(classify("/api/files/cat.jpg") is PictureSource.Portal)
  }

  @Test
  fun theSameHostOutsideTheApiOrOnAnotherPortOrSchemeIsNotThePortalsOwn() {
    assertTrue(classify("https://portal.example/uploads/cat.jpg") is PictureSource.Plain)
    assertTrue(classify("https://portal.example:8443/api/files/cat.jpg") is PictureSource.Plain)
    assertTrue(classify("https://portal.example/api-other/cat.jpg") is PictureSource.Plain)
    assertTrue(classify("https://portal.example.evil.test/api/cat.jpg") is PictureSource.Plain)
    assertTrue(classify("https://portal.example/api/../uploads/cat.jpg") is PictureSource.Plain)
  }

  @Test
  fun aRelativeAddressResolvesAgainstThePortal() {
    val s = classify("/uploads/cat.jpg") as PictureSource.Plain
    assertEquals("https://portal.example/uploads/cat.jpg", s.url)
    val p = classify("//images.example/cat.jpg") as PictureSource.Plain
    assertEquals("https://images.example/cat.jpg", p.url)
  }

  @Test
  fun httpAndEverythingElseIsRefused() {
    for (a in listOf("http://images.example/cat.jpg", "cat.jpg", "img/cat.jpg", "file:///sdcard/a.jpg", "javascript:alert(1)", "ftp://x/a.jpg", "", "   ", null)) {
      assertTrue("$a", classify(a) is PictureSource.Refused)
    }
  }

  @Test
  fun aBase64PictureIsDecodedInPlace() {
    val bytes = byteArrayOf(1, 2, 3, 4, 5, 6, 7)
    val s = classify("data:image/png;base64," + Base64.getEncoder().encodeToString(bytes)) as PictureSource.Inline
    assertArrayEquals(bytes, s.bytes)
  }

  @Test
  fun aDataPictureThatIsTooBigNotBase64NotAnImageOrSvgIsRefused() {
    val big = Base64.getEncoder().encodeToString(ByteArray(2000))
    assertTrue(classify("data:image/png;base64,$big") is PictureSource.Refused)
    assertTrue(classify("data:image/png,abc") is PictureSource.Refused)
    assertTrue(classify("data:text/html;base64,PGI+") is PictureSource.Refused)
    assertTrue(classify("data:image/svg+xml;base64,PHN2Zz4=") is PictureSource.Refused)
    assertTrue(classify("data:image/png;base64") is PictureSource.Refused)
    assertTrue(classify("data:image/png;base64,") is PictureSource.Refused)
  }
}
