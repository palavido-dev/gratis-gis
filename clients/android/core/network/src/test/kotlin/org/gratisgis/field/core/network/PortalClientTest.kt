// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.plugins.HttpTimeoutCapability
import io.ktor.client.plugins.HttpTimeoutConfig
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import io.ktor.utils.io.readRemaining
import kotlinx.io.readByteArray
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class PortalClientTest {

  private class FakeTokens(var access: String?, var refreshed: String? = null) : TokenProvider {
    var refreshCalls = 0
    override suspend fun accessToken(): String? = access
    override suspend fun refreshAccessToken(): String? {
      refreshCalls += 1
      access = refreshed
      return refreshed
    }
  }

  private val jsonHeaders = headersOf(HttpHeaders.ContentType, "application/json")

  @Test
  fun sendsTheBearerTokenOnTheFirstRequestAndParsesRows() = runTest {
    var seenAuth: String? = null
    val engine = MockEngine { request ->
      seenAuth = request.headers[HttpHeaders.Authorization]
      assertEquals("https://portal.example/api/items?type=data_collection&full=1&limit=100&offset=0", request.url.toString())
      respond(
        """[{"id":"c1","title":"Trail survey","type":"data_collection","data":{"version":1,"mapId":"m1"},"extra":true}]""",
        HttpStatusCode.OK,
        jsonHeaders,
      )
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      val rows = client.listCollections()
      assertEquals("Bearer tok", seenAuth)
      assertEquals(1, rows.size)
      assertEquals("Trail survey", rows[0].title)
      assertEquals("m1", rows[0].data?.get("mapId")?.toString()?.trim('"'))
      assertNull(rows[0].description)
    }
  }

  /** A portal with [total] collections that answers `limit` and `offset` and sends `X-Total-Count`, as the real one does. */
  private fun pagedPortal(total: Int, seen: MutableList<String> = mutableListOf(), countHeader: Boolean = true, honourOffset: Boolean = true) =
    MockEngine { request ->
      seen += request.url.toString()
      val limit = request.url.parameters["limit"]!!.toInt()
      val offset = if (honourOffset) request.url.parameters["offset"]!!.toInt() else 0
      val n = maxOf(0, minOf(limit, total - offset))
      val rows = (0 until n).joinToString(",", "[", "]") { """{"id":"c${offset + it}","title":"C","type":"data_collection","data":{"mapId":"m"}}""" }
      val headers = if (countHeader) {
        headersOf(HttpHeaders.ContentType to listOf("application/json"), "X-Total-Count" to listOf(total.toString()))
      } else {
        jsonHeaders
      }
      respond(rows, HttpStatusCode.OK, headers)
    }

  @Test
  fun aListOfThreeHundredFiftyCollectionsIsReadToTheEnd() = runTest {
    val seen = mutableListOf<String>()
    PortalClient("https://portal.example/api", FakeTokens("tok"), pagedPortal(350, seen)).use { client ->
      val answer = client.listCollectionsPaged()
      assertEquals(350, answer.items.size)
      assertEquals(350, answer.items.map { it.id }.toSet().size)
      assertTrue(answer.complete)
      assertEquals(4, seen.size)
      assertTrue(seen[1].endsWith("limit=100&offset=100"))
    }
  }

  @Test
  fun aListThatEndsOnAFullPageIsStillReadToTheEnd() = runTest {
    PortalClient("https://portal.example/api", FakeTokens("tok"), pagedPortal(200)).use { client ->
      val answer = client.listCollectionsPaged()
      assertEquals(200, answer.items.size)
      assertTrue(answer.complete)
    }
  }

  @Test
  fun anOlderPortalWithNoCountStillEndsOnTheShortPage() = runTest {
    PortalClient("https://portal.example/api", FakeTokens("tok"), pagedPortal(250, countHeader = false)).use { client ->
      val answer = client.listCollectionsPaged()
      assertEquals(250, answer.items.size)
      assertTrue(answer.complete)
    }
  }

  @Test
  fun aPortalThatIgnoresOffsetIsNeverTakenForWhole() = runTest {
    PortalClient("https://portal.example/api", FakeTokens("tok"), pagedPortal(350, honourOffset = false)).use { client ->
      val answer = client.listCollectionsPaged()
      assertEquals(100, answer.items.size)
      assertEquals(false, answer.complete)
    }
  }

  @Test
  fun aListThatCameUpShortOfTheCountIsNotWhole() = runTest {
    // The portal says 120 but only ever sends 100 (rows moved while the pages were read, twice).
    val engine = MockEngine { request ->
      val offset = request.url.parameters["offset"]!!.toInt()
      val rows = if (offset == 0) (0 until 100).joinToString(",", "[", "]") { """{"id":"c$it","title":"C","type":"data_collection","data":{"mapId":"m"}}""" } else "[]"
      respond(rows, HttpStatusCode.OK, headersOf(HttpHeaders.ContentType to listOf("application/json"), "X-Total-Count" to listOf("120")))
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      assertEquals(false, client.listCollectionsPaged().complete)
    }
  }

  @Test
  fun aCollectionUnsharedBetweenPageOneAndPageTwoIsNeverTakenForWhole() = runTest {
    // 300 collections; one is unshared after page 1, so the count drops to 299 and every later row moves up one.
    // Page 2 then skips an old row and the read still ends on 299 rows, which only the changed count gives away.
    val seen = mutableListOf<String>()
    val engine = MockEngine { request ->
      seen += request.url.toString()
      val offset = request.url.parameters["offset"]!!.toInt()
      val total = if (offset == 0) 300 else 299
      val n = maxOf(0, minOf(100, total - offset))
      val rows = (0 until n).joinToString(",", "[", "]") { """{"id":"c${offset + it}","title":"C","type":"data_collection","data":{"mapId":"m"}}""" }
      respond(rows, HttpStatusCode.OK, headersOf(HttpHeaders.ContentType to listOf("application/json"), "X-Total-Count" to listOf(total.toString())))
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      assertEquals(false, client.listCollectionsPaged().complete)
      // It tried again, a limited number of times.
      assertTrue(seen.size in 4..12)
    }
  }

  @Test
  fun anItemIsGoneOnlyOnA404Or403() = runTest {
    suspend fun gone(status: HttpStatusCode): Boolean {
      val engine = MockEngine { respond("""{"message":"x"}""", status, jsonHeaders) }
      return PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { it.itemIsGone("n1") }
    }
    assertEquals(true, gone(HttpStatusCode.NotFound))
    assertEquals(true, gone(HttpStatusCode.Forbidden))
    assertEquals(false, gone(HttpStatusCode.Unauthorized))
    assertEquals(false, gone(HttpStatusCode.InternalServerError))
    assertEquals(false, gone(HttpStatusCode.ServiceUnavailable))
    val ok = MockEngine { respond("""{"id":"n1","title":"N","type":"network"}""", HttpStatusCode.OK, jsonHeaders) }
    assertEquals(false, PortalClient("https://portal.example/api", FakeTokens("tok"), ok).use { it.itemIsGone("n1") })
  }

  @Test
  fun aPageThatFailsFailsTheWholeRead() = runTest {
    val engine = MockEngine { request ->
      if (request.url.parameters["offset"] == "0") {
        respond((0 until 100).joinToString(",", "[", "]") { """{"id":"c$it","title":"C","type":"data_collection","data":{"mapId":"m"}}""" }, HttpStatusCode.OK, jsonHeaders)
      } else {
        respond("""{"message":"down"}""", HttpStatusCode.InternalServerError, jsonHeaders)
      }
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      try {
        client.listCollectionsPaged()
        fail("a failed page must not hand back the pages before it")
      } catch (_: Exception) {
        // expected
      }
    }
  }

  @Test
  fun theNetworkListIsReadPastTwoHundredToo() = runTest {
    val engine = MockEngine { request ->
      val limit = request.url.parameters["limit"]!!.toInt()
      val offset = request.url.parameters["offset"]!!.toInt()
      val n = maxOf(0, minOf(limit, 230 - offset))
      respond((0 until n).joinToString(",", "[", "]") { """{"id":"n${offset + it}","title":"N","type":"network"}""" }, HttpStatusCode.OK, jsonHeaders)
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      val answer = client.listNetworksPaged()
      assertEquals(230, answer.items.size)
      assertTrue(answer.complete)
    }
  }

  @Test
  fun collectionsWithNeitherMapNorTargetsAreLeftOutOfTheList() = runTest {
    val engine = MockEngine {
      respond(
        """[{"id":"a","title":"A","type":"data_collection","data":{"mapId":"m1"}},
           {"id":"b","title":"B","type":"data_collection","data":{"targets":[],"entry":"form"}},
           {"id":"c","title":"C","type":"data_collection","data":{"entry":"form","targets":[{"dataLayerId":"d1","layerKey":"t"}]}}]""",
        HttpStatusCode.OK,
        jsonHeaders,
      )
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      assertEquals(listOf("a", "c"), client.listCollections().map { it.id })
    }
  }

  @Test
  fun refreshesOnceOn401AndRetries() = runTest {
    var calls = 0
    val engine = MockEngine { request ->
      calls += 1
      if (request.headers[HttpHeaders.Authorization] == "Bearer fresh") {
        respond("""{"id":"x","title":"X","type":"data_collection"}""", HttpStatusCode.OK, jsonHeaders)
      } else {
        respond(
          """{"statusCode":401,"message":"Unauthorized"}""",
          HttpStatusCode.Unauthorized,
          headersOf(
            HttpHeaders.ContentType to listOf("application/json"),
            HttpHeaders.WWWAuthenticate to listOf("Bearer"),
          ),
        )
      }
    }
    val tokens = FakeTokens(access = "stale", refreshed = "fresh")
    PortalClient("https://portal.example/api", tokens, engine).use { client ->
      val item = client.getItem("x")
      assertEquals("X", item.title)
      assertEquals(1, tokens.refreshCalls)
      assertEquals(2, calls)
    }
  }

  private class NotedTokens(access: String?, refreshed: String? = null) : TokenProvider {
    private val inner = FakeTokens(access, refreshed)
    val noted = mutableListOf<Triple<Int, String?, String?>>()
    override suspend fun accessToken(): String? = inner.accessToken()
    override suspend fun refreshAccessToken(): String? = inner.refreshAccessToken()
    override fun noteResponse(status: Int, code: String?, token: String?) {
      noted += Triple(status, code, token)
    }
  }

  private fun endedAnswer(request: io.ktor.client.request.HttpRequestData, goodToken: String? = null) =
    if (goodToken != null && request.headers[HttpHeaders.Authorization] == "Bearer $goodToken") {
      null
    } else {
      """{"statusCode":401,"code":"provider_signin_required","message":"Sign in again"}"""
    }

  @Test
  fun theTokenTheRefusedRequestCarriedIsPassedOnWithTheAnswerCode() = runTest {
    val engine = MockEngine { request ->
      respond(endedAnswer(request)!!, HttpStatusCode.Unauthorized, headersOf(HttpHeaders.ContentType to listOf("application/json"), HttpHeaders.WWWAuthenticate to listOf("Bearer")))
    }
    val tokens = NotedTokens(access = "tok", refreshed = "fresh")
    PortalClient("https://portal.example/api", tokens, engine).use { client ->
      runCatching { client.getItem("x") }
    }
    val withCode = tokens.noted.filter { it.second == "provider_signin_required" }
    assertTrue("the answer's code reached the session", withCode.isNotEmpty())
    assertTrue("every such answer says which token it was for", withCode.all { it.third != null })
    assertEquals("the retried request carried the refreshed token", "fresh", withCode.last().third)
  }

  @Test
  fun aPresignedUrlThatAnswers401NeverGetsTheToken() = runTest {
    val seen = mutableListOf<String?>()
    val engine = MockEngine { request ->
      seen += request.headers[HttpHeaders.Authorization]
      respond(
        "denied",
        HttpStatusCode.Unauthorized,
        headersOf(HttpHeaders.WWWAuthenticate to listOf("Bearer")),
      )
    }
    val tokens = FakeTokens(access = "secret", refreshed = "fresher")
    PortalClient("https://portal.example/api", tokens, engine).use { client ->
      runCatching { client.putPresigned("https://storage.example/bucket/key?sig=1", byteArrayOf(1, 2), "image/jpeg") }
    }
    assertEquals("one try, no retry with a token", listOf<String?>(null), seen)
    assertEquals(0, tokens.refreshCalls)
  }

  @Test
  fun aFileIsSentFromDiskWithItsLengthAndWithoutTheToken() = runTest {
    val file = java.io.File.createTempFile("clip", ".mp4")
    val content = ByteArray(3_000_000) { (it % 251).toByte() }
    file.writeBytes(content)
    var length: Long? = null
    var auth: String? = "unset"
    var received = ByteArray(0)
    val engine = MockEngine { request ->
      length = request.body.contentLength
      auth = request.headers[HttpHeaders.Authorization]
      received = (request.body as io.ktor.http.content.OutgoingContent.ReadChannelContent).readFrom().readRemaining().readByteArray()
      respond("", HttpStatusCode.OK)
    }
    PortalClient("https://portal.example/api", FakeTokens("secret"), engine).use { client ->
      client.putPresignedFile("https://storage.example/bucket/key?sig=1", file, "video/mp4")
    }
    assertEquals(content.size.toLong(), length)
    assertEquals(null, auth)
    assertTrue(content.contentEquals(received))
    file.delete()
  }

  @Test
  fun mapsStatusesToTheSharedTaxonomy() = runTest {
    val cases = listOf(
      HttpStatusCode.Forbidden to PortalError.Auth::class,
      HttpStatusCode.NotFound to PortalError.NotFound::class,
      HttpStatusCode.UnprocessableEntity to PortalError.Validation::class,
      HttpStatusCode.Conflict to PortalError.Conflict::class,
      HttpStatusCode.TooManyRequests to PortalError.RateLimit::class,
      HttpStatusCode.InternalServerError to PortalError.Server::class,
    )
    for ((status, expected) in cases) {
      val engine = MockEngine {
        respond(
          """{"statusCode":${status.value},"message":["first problem","second problem"]}""",
          status,
          headersOf(
            HttpHeaders.ContentType to listOf("application/json"),
            HttpHeaders.RetryAfter to listOf("7"),
          ),
        )
      }
      PortalClient("https://portal.example/api", FakeTokens("t"), engine).use { client ->
        try {
          client.getItem("x")
          fail("expected ${expected.simpleName} for ${status.value}")
        } catch (e: PortalError) {
          assertTrue("got ${e::class.simpleName} for ${status.value}", expected.isInstance(e))
          assertEquals(status.value, e.status)
          assertEquals("first problem; second problem", e.message)
          if (e is PortalError.RateLimit) assertEquals(7L, e.retryAfterSeconds)
        }
      }
    }
  }

  @Test
  fun a503WithRetryAfterIsRateLimitingNotAServerFault() {
    val e = PortalError.forStatus(503, "saturated", "30")
    assertTrue(e is PortalError.RateLimit)
    assertEquals(30L, (e as PortalError.RateLimit).retryAfterSeconds)
    assertTrue(PortalError.forStatus(503, "down", null) is PortalError.Server)
  }

  @Test
  fun discoveryReadsPortalInfo() = runTest {
    val engine = MockEngine { request ->
      assertEquals("https://portal.example/api/portal-info", request.url.toString())
      assertNull(request.headers[HttpHeaders.Authorization])
      respond(
        """{"name":"Demo","version":"0.9.113","api":{"baseUrl":"https://portal.example/api"},"auth":{"type":"oidc","issuer":"https://auth.example/realms/gratis-gis"},"features":{"feedback":true}}""",
        HttpStatusCode.OK,
        jsonHeaders,
      )
    }
    val info = PortalClient.discover("https://portal.example/", engine)
    assertEquals("Demo", info.name)
    assertEquals("https://auth.example/realms/gratis-gis", info.auth.issuer)
  }

  @Test
  fun getLayerDeltaPassesSinceAndLimit() = runTest {
    val engine = MockEngine { request ->
      assertEquals(
        "https://portal.example/api/items/dl1/layers/main/delta?since=42&limit=10000",
        request.url.toString(),
      )
      respond(
        """{"syncVersion":50,"since":42,"truncated":false,"changes":[{"observationId":"o1","entity":"e1","kind":"update","syncVersion":43,"geometry":null,"properties":{"n":1}}]}""",
        HttpStatusCode.OK,
        jsonHeaders,
      )
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      val body = client.getLayerDelta("dl1", "main", since = 42, limit = 10_000)
      assertEquals(50L, body.syncVersion)
      assertEquals(42L, body.since)
      assertEquals(1, body.changes.size)
      assertEquals("e1", body.changes[0].entity)
      assertEquals("update", body.changes[0].kind)
    }
  }

  @Test
  fun getLayerDeltaPassesAfterAndReadsNextCursor() = runTest {
    val engine = MockEngine { request ->
      assertEquals(
        "https://portal.example/api/items/dl1/layers/main/delta?since=43&after=o1&limit=10000",
        request.url.toString(),
      )
      respond(
        """{"syncVersion":50,"since":43,"truncated":true,"nextSince":43,"nextAfter":"o2","changes":[{"observationId":"o2","entity":"e2","kind":"create","syncVersion":43,"createdBy":"u1","createdAt":"2026-11-08T00:00:00.000Z","geometry":null,"properties":{}}]}""",
        HttpStatusCode.OK,
        jsonHeaders,
      )
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      val body = client.getLayerDelta("dl1", "main", since = 43, limit = 10_000, after = "o1")
      assertEquals(43L, body.nextSince)
      assertEquals("o2", body.nextAfter)
      assertEquals("u1", body.changes[0].createdBy)
    }
  }

  @Test
  fun getLayerGeoJsonPagesWithLimitCursorAndAt() = runTest {
    val engine = MockEngine { request ->
      assertEquals("5000", request.url.parameters["limit"])
      assertEquals("c1", request.url.parameters["cursor"])
      assertEquals("2026-11-08T00:00:00.000Z", request.url.parameters["at"])
      respond("""{"type":"FeatureCollection","features":[],"nextCursor":null}""", HttpStatusCode.OK, jsonHeaders)
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      client.getLayerGeoJson("dl1", "main", limit = 5_000, cursor = "c1", at = "2026-11-08T00:00:00.000Z")
    }
  }

  @Test
  fun patchFeatureReturnsTheWrittenFeature() = runTest {
    val engine = MockEngine {
      respond(
        """{"type":"Feature","id":"g1","properties":{"name":"x","_observation_id":"obs-2"}}""",
        HttpStatusCode.OK,
        jsonHeaders,
      )
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      val written = client.patchFeature("dl1", "main", "g1", kotlinx.serialization.json.JsonObject(emptyMap()), null)
      assertEquals(
        "obs-2",
        (written?.get("properties") as? kotlinx.serialization.json.JsonObject)
          ?.get("_observation_id")?.toString()?.trim('"'),
      )
    }
  }

  @Test
  fun patchFeatureWithoutAJsonBodyReturnsNull() = runTest {
    val engine = MockEngine { respond("", HttpStatusCode.NoContent) }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      assertNull(client.patchFeature("dl1", "main", "g1", kotlinx.serialization.json.JsonObject(emptyMap()), null))
    }
  }

  @Test
  fun packageDownloadHasNoOverallRequestTimeout() = runTest {
    var requestTimeout: Long? = null
    var socketTimeout: Long? = null
    val engine = MockEngine { request ->
      val config = request.getCapabilityOrNull(HttpTimeoutCapability)
      requestTimeout = config?.requestTimeoutMillis
      socketTimeout = config?.socketTimeoutMillis
      respond(ByteArray(10) { it.toByte() }, HttpStatusCode.OK)
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      val out = java.io.ByteArrayOutputStream()
      assertEquals(10L, client.downloadOfflinePackage("c1", "p1", out))
      // A large package must not be cut off by the client-wide 60 s
      // limit; the socket timeout still catches a stalled transfer.
      assertEquals(HttpTimeoutConfig.INFINITE_TIMEOUT_MS, requestTimeout)
      assertEquals(60_000L, socketTimeout)
    }
  }

  @Test
  fun theTokenGoesOnlyToTheApiHostAndPath() {
    val api = "https://portal.example/api"
    fun under(url: String) = PortalClient.isApiUrl(api, io.ktor.http.Url(url))
    assertEquals(true, under("https://portal.example/api/items"))
    assertEquals(true, under("https://portal.example/api"))
    assertEquals(false, under("https://portal.example/api-other/items"))
    assertEquals(false, under("https://portal.example/storage/upload/1"))
    assertEquals(false, under("https://storage.example/api/items"))
    assertEquals(false, under("http://portal.example/api/items"))
    assertEquals(false, under("https://portal.example:8443/api/items"))
    assertEquals(false, under("https://portal.example/api/%2e%2e/storage/x"))
  }

  @Test
  fun aPortalPhotoUrlIsReachedOnTheApiNotThroughTheWebApp() {
    val api = "https://portal.example/api"
    fun to(url: String) = PortalClient.portalUrl(api, url)
    // The web app's path is forwarded to the API by the web server, which only a browser session can use.
    assertEquals("https://portal.example/api/storage/private/feature-attachment/abc.jpg", to("/api/portal/storage/private/feature-attachment/abc.jpg"))
    assertEquals("https://portal.example/api/storage/private/feature-attachment/o/org1/abc.jpg", to("https://portal.example/api/portal/storage/private/feature-attachment/o/org1/abc.jpg"))
    assertEquals("https://portal.example:443/api/storage/private/x/1", to("/api/storage/private/x/1"))
    assertEquals("https://portal.example:443/api/storage/private/x/1", to("https://portal.example/api/storage/private/x/1"))
    // The token goes only to this portal's API.
    assertEquals(null, to("https://other.example/api/portal/storage/private/x/1"))
    assertEquals(null, to("/assets/logo.png"))
    assertEquals(null, to("storage/private/x/1"))
  }

  @Test
  fun streamsANetworkPackageOneLineAtATimeAndReturnsTheEtag() = runTest {
    val engine = MockEngine { request ->
      assertEquals("https://portal.example/api/networks/n1/package?max=150000", request.url.toString())
      respond(
        "{\"header\":{}}\n{\"layer\":\"pipes\",\"features\":[]}\n{\"end\":{\"features\":0}}\n",
        HttpStatusCode.OK,
        headersOf(HttpHeaders.ETag, "\"v1\""),
      )
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      val lines = mutableListOf<String>()
      val r = client.streamNetworkPackage("n1", 150_000) { lines += it }
      assertEquals(3, lines.size)
      assertTrue(lines[2].startsWith("{\"end\""))
      assertEquals(NetworkPackageResult.Done("\"v1\""), r)
    }
  }

  @Test
  fun aNetworkPackageThatHasNotChangedComesBackAsNotModified() = runTest {
    var sent: String? = null
    val engine = MockEngine { request ->
      sent = request.headers[HttpHeaders.IfNoneMatch]
      respond("", HttpStatusCode.NotModified)
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      val r = client.streamNetworkPackage("n1", 150_000, etag = "\"v1\"") { fail("no lines expected") }
      assertEquals("\"v1\"", sent)
      assertEquals(NetworkPackageResult.NotModified, r)
    }
  }

  @Test
  fun anOlderPortalThatIgnoresTheNetworkTypeListsNoNetworks() = runTest {
    val engine = MockEngine {
      respond(
        """[{"id":"a","title":"A map","type":"map"},{"id":"b","title":"Mains","type":"network"},{"id":"c","title":"Layer","type":"data_layer"}]""",
        HttpStatusCode.OK,
        jsonHeaders,
      )
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      assertEquals(listOf("b"), client.listNetworks().map { it.id })
    }
  }

  @Test
  fun aNetworkThatEndsOnTooLargeIsNeverKept() = runTest {
    val engine = MockEngine {
      respond("{\"header\":{}}\n{\"tooLarge\":{\"limit\":10}}\n", HttpStatusCode.OK, headersOf(HttpHeaders.ETag, "\"v1\""))
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      assertEquals(NetworkPackageResult.TooLarge(10), client.streamNetworkPackage("n1", 10) { })
    }
  }

  @Test
  fun aNetworkThatStopsBeforeItsEndLineIsIncomplete() = runTest {
    val engine = MockEngine {
      respond("{\"header\":{}}\n{\"layer\":\"pipes\",\"features\":[]}\n", HttpStatusCode.OK, headersOf(HttpHeaders.ETag, "\"v1\""))
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      assertEquals(NetworkPackageResult.Incomplete, client.streamNetworkPackage("n1", 10) { })
    }
  }

  @Test
  fun aLineLongerThanOneReadIsDeliveredWhole() = runTest {
    val big = "x".repeat(200_000)
    val engine = MockEngine {
      respond("{\"header\":\"$big\"}\n{\"end\":{\"features\":0}}\n", HttpStatusCode.OK, headersOf(HttpHeaders.ETag, "\"v1\""))
    }
    PortalClient("https://portal.example/api", FakeTokens("tok"), engine).use { client ->
      val lines = mutableListOf<String>()
      client.streamNetworkPackage("n1", 10) { lines += it }
      assertEquals(2, lines.size)
      assertEquals(200_000 + "{\"header\":\"\"}".length, lines[0].length)
    }
  }
}
