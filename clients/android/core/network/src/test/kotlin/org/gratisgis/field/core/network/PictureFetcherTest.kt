// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.respondError
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import io.ktor.utils.io.ByteChannel
import io.ktor.utils.io.writeFully
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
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

  @Test
  fun aRedirectOffTheApiThenA401ChallengeGetsNoTokenAndStartsNoRefresh() = runTest {
    val seen = mutableListOf<Pair<String, String?>>()
    val engine = MockEngine { request ->
      seen += request.url.toString() to request.headers[HttpHeaders.Authorization]
      if (request.url.host == "portal.example") {
        respond("", HttpStatusCode.Found, headersOf(HttpHeaders.Location, "https://evil.example/x"))
      } else {
        respond("", HttpStatusCode.Unauthorized, headersOf(HttpHeaders.WWWAuthenticate, "Bearer realm=\"x\""))
      }
    }
    var refreshes = 0
    val tokens = object : TokenProvider {
      override suspend fun accessToken(): String? = "secret"
      override suspend fun refreshAccessToken(): String? {
        refreshes += 1
        return "fresh"
      }
    }
    PortalClient("https://portal.example/api", tokens, engine).use { client ->
      try {
        client.getBytes("https://portal.example/api/files/pic.png", 100)
      } catch (e: Exception) {
        // The picture is refused; what matters is who saw the token.
      }
    }
    assertTrue(seen.any { it.first.startsWith("https://evil.example") })
    for ((url, auth) in seen.filter { it.first.startsWith("https://evil.example") }) assertNull("token sent to $url", auth)
    assertEquals("a 401 from another host starts no refresh", 0, refreshes)
  }

  @Test
  fun aBodyWithNoLengthIsStoppedAtTheCapAndNotReadWhole() = runTest {
    val written = java.util.concurrent.atomic.AtomicLong()
    val engine = MockEngine {
      val channel = ByteChannel()
      CoroutineScope(Dispatchers.Default).launch {
        try {
          repeat(800) {
            channel.writeFully(ByteArray(64 * 1024))
            channel.flush()
            written.addAndGet(64L * 1024)
          }
          channel.close()
        } catch (e: Throwable) {
          // The reader gave up and closed the channel: the writer stops here.
        }
      }
      respond(channel, HttpStatusCode.OK)
    }
    PictureFetcher(engine).use { f -> assertNull(f.fetch("https://images.example/a.png", 1_000_000)) }
    // 50 MB were on offer; the reader stopped at the cap, so the writer is held back by the channel's own limit.
    assertTrue("the writer was allowed ${written.get()} bytes", written.get() < 8_000_000)
  }

  @Test
  fun theSignedInClientStopsReadingAtItsCapToo() = runTest {
    val written = java.util.concurrent.atomic.AtomicLong()
    val engine = MockEngine {
      val channel = ByteChannel()
      CoroutineScope(Dispatchers.Default).launch {
        try {
          repeat(800) {
            channel.writeFully(ByteArray(64 * 1024))
            channel.flush()
            written.addAndGet(64L * 1024)
          }
          channel.close()
        } catch (e: Throwable) {
        }
      }
      respond(channel, HttpStatusCode.OK)
    }
    val tokens = object : TokenProvider {
      override suspend fun accessToken(): String? = "secret"
      override suspend fun refreshAccessToken(): String? = null
    }
    PortalClient("https://portal.example/api", tokens, engine).use { client ->
      try {
        client.getBytes("https://portal.example/api/files/big.bin", 1_000_000)
        org.junit.Assert.fail("a body past the cap is refused")
      } catch (e: PortalError) {
        // refused
      }
    }
    assertTrue("the writer was allowed ${written.get()} bytes", written.get() < 8_000_000)
  }
}
