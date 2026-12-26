// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.respondError
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PictureFetcherTest {
  private val body = byteArrayOf(9, 8, 7)

  @Test
  fun readsAPictureAndSendsNoCredentialsOfAnyKind() = runTest {
    var seen: io.ktor.http.Headers? = null
    val engine = MockEngine { request ->
      seen = request.headers
      respond(body, HttpStatusCode.OK)
    }
    PictureFetcher(engine).use { f ->
      assertArrayEquals(body, f.fetch("https://images.example/a.png", 100))
    }
    assertNull(seen!![HttpHeaders.Authorization])
    assertNull(seen!![HttpHeaders.Cookie])
    assertNull(seen!![HttpHeaders.Referrer])
  }

  @Test
  fun followsAnHttpsRedirectWithNoCredentialsAndRefusesOneToHttp() = runTest {
    val urls = mutableListOf<String>()
    val engine = MockEngine { request ->
      urls += request.url.toString()
      assertNull(request.headers[HttpHeaders.Authorization])
      when (request.url.encodedPath) {
        "/a.png" -> respond("", HttpStatusCode.Found, headersOf(HttpHeaders.Location, "https://cdn.example/b.png"))
        "/b.png" -> respond(body, HttpStatusCode.OK)
        else -> respondError(HttpStatusCode.NotFound)
      }
    }
    PictureFetcher(engine).use { f -> assertArrayEquals(body, f.fetch("https://images.example/a.png", 100)) }
    assertEquals(listOf("https://images.example/a.png", "https://cdn.example/b.png"), urls)

    val down = MockEngine { respond("", HttpStatusCode.Found, headersOf(HttpHeaders.Location, "http://cdn.example/b.png")) }
    PictureFetcher(down).use { f -> assertNull(f.fetch("https://images.example/a.png", 100)) }
  }

  @Test
  fun givesUpOnALoopAnErrorAnOversizeBodyAndAnEmptyOne() = runTest {
    val loop = MockEngine { respond("", HttpStatusCode.Found, headersOf(HttpHeaders.Location, "https://images.example/a.png")) }
    PictureFetcher(loop).use { f -> assertNull(f.fetch("https://images.example/a.png", 100)) }
    PictureFetcher(MockEngine { respondError(HttpStatusCode.InternalServerError) }).use { f -> assertNull(f.fetch("https://images.example/a.png", 100)) }
    PictureFetcher(MockEngine { respond(ByteArray(500), HttpStatusCode.OK) }).use { f -> assertNull(f.fetch("https://images.example/a.png", 100)) }
    PictureFetcher(MockEngine { respond(ByteArray(0), HttpStatusCode.OK) }).use { f -> assertNull(f.fetch("https://images.example/a.png", 100)) }
    PictureFetcher(MockEngine { respond(body, HttpStatusCode.OK) }).use { f -> assertNull(f.fetch("http://images.example/a.png", 100)) }
  }

  @Test
  fun aHostThatThrowsIsNullAndNeverAFailure() = runTest {
    PictureFetcher(MockEngine { throw java.io.IOException("down") }).use { f -> assertNull(f.fetch("https://images.example/a.png", 100)) }
  }

  @Test
  fun theSignedInClientNeverCarriesTheTokenToAnotherHostAfterARedirect() = runTest {
    val seen = mutableListOf<Pair<String, String?>>()
    val engine = MockEngine { request ->
      seen += request.url.toString() to request.headers[HttpHeaders.Authorization]
      if (request.url.host == "portal.example") {
        respond("", HttpStatusCode.Found, headersOf(HttpHeaders.Location, "https://cdn.example/pic.png"))
      } else {
        respond(body, HttpStatusCode.OK)
      }
    }
    val tokens = object : TokenProvider {
      override suspend fun accessToken(): String? = "secret"
      override suspend fun refreshAccessToken(): String? = null
    }
    PortalClient("https://portal.example/api", tokens, engine).use { client ->
      assertArrayEquals(body, client.getBytes("https://portal.example/api/files/pic.png", 100))
    }
    assertEquals("Bearer secret", seen.first { it.first.startsWith("https://portal.example") }.second)
    assertTrue(seen.any { it.first.startsWith("https://cdn.example") })
    assertNull(seen.first { it.first.startsWith("https://cdn.example") }.second)
  }
}
