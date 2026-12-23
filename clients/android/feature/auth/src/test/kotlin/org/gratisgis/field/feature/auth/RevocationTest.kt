// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.engine.mock.respondError
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import java.io.IOException
import java.util.Base64
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RevocationTest {
  private val issuer = "https://auth.example/realms/gratis-gis"
  private val discovery = """{"issuer":"$issuer","authorization_endpoint":"$issuer/auth","token_endpoint":"$issuer/token"}"""
  private val json = headersOf(HttpHeaders.ContentType, "application/json")

  private fun jwt(): String {
    val enc = Base64.getUrlEncoder().withoutPadding()
    return enc.encodeToString("""{"alg":"RS256"}""".toByteArray()) + "." +
      enc.encodeToString("""{"sub":"u1","iss":"$issuer","preferred_username":"matt","exp":9999999999}""".toByteArray()) + ".sig"
  }

  private class Mem(override var sighting: Sighting? = null) : RevocationStore

  // The rule itself.

  @Test
  fun onlyThePortalNamingTheAccountIsASignal() {
    assertTrue(RevocationSignal.fromApi(401, "account_disabled"))
    assertTrue(RevocationSignal.fromApi(401, "account_deleted"))
    assertFalse("a 401 with no code is an expired token", RevocationSignal.fromApi(401, null))
    assertFalse(RevocationSignal.fromApi(401, "org_mismatch"))
    assertFalse(RevocationSignal.fromApi(500, "account_disabled"))
    assertFalse(RevocationSignal.fromApi(429, null))
    assertTrue(RevocationSignal.fromRefresh(400, "invalid_grant", "User disabled"))
    assertFalse("an idled-out or revoked session", RevocationSignal.fromRefresh(400, "invalid_grant", "Session not active"))
    assertFalse(RevocationSignal.fromRefresh(400, "invalid_grant", null))
    // Keycloak 26.8.2: only a real disable says "User disabled"; a deleted user, a signed-out-everywhere session and
    // an idle session each say something else.
    assertFalse(RevocationSignal.fromRefresh(400, "invalid_grant", "Offline user session not found"))
    assertFalse(RevocationSignal.fromRefresh(400, "invalid_grant", "Stale token"))
    assertFalse(RevocationSignal.fromRefresh(400, "invalid_grant", "Token is not active"))
    assertFalse(RevocationSignal.fromRefresh(401, "invalid_client", "Invalid client or Invalid client credentials"))
    assertFalse(RevocationSignal.fromRefresh(400, "invalid_grant", "User disabled by an admin, see the log"))
    assertTrue(RevocationSignal.fromRefresh(400, "invalid_grant", "user disabled"))
    assertFalse(RevocationSignal.fromRefresh(503, "invalid_grant", "User disabled"))
    assertFalse(RevocationSignal.fromRefresh(429, null, null))
  }

  @Test
  fun aSignalMustBeSeenTwiceTenMinutesApart() {
    var now = 1_000L
    val watch = RevocationWatch(Mem(), { now })
    assertEquals(RevocationWatch.Outcome.FIRST, watch.signal("u1|a"))
    now += 9 * 60_000
    assertEquals(RevocationWatch.Outcome.WAITING, watch.signal("u1|a"))
    now += 2 * 60_000
    assertEquals(RevocationWatch.Outcome.CONFIRMED, watch.signal("u1|a"))
  }

  @Test
  fun aSightingOfOneAccountNeverConfirmsAnother() {
    var now = 1_000L
    val watch = RevocationWatch(Mem(), { now })
    assertEquals(RevocationWatch.Outcome.FIRST, watch.signal("u1|a"))
    now += 60 * 60_000
    assertEquals("a different account starts over", RevocationWatch.Outcome.FIRST, watch.signal("u2|a"))
    now += 11 * 60_000
    assertEquals(RevocationWatch.Outcome.CONFIRMED, watch.signal("u2|a"))
  }

  @Test
  fun aClockThatWentBackStartsOver() {
    var now = 10_000_000L
    val watch = RevocationWatch(Mem(), { now })
    watch.signal("u1|a")
    now = 1_000L
    assertEquals(RevocationWatch.Outcome.FIRST, watch.signal("u1|a"))
  }

  @Test
  fun anAccountThatIsFineAgainIsForgotten() {
    var now = 1_000L
    val watch = RevocationWatch(Mem(), { now })
    watch.signal("u1|a")
    watch.clear()
    now += 60 * 60_000
    assertEquals("the clock starts again", RevocationWatch.Outcome.FIRST, watch.signal("u1|a"))
  }

  // The session.

  private fun makeSession(engine: MockEngine, watch: RevocationWatch?, clock: () -> Long, revoked: () -> Unit): Pair<AuthSession, InMemoryTokenStore> {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
    return AuthSession(store, engine = engine, clock = clock, revocation = watch, onRevoked = revoked) to store
  }

  private fun refusing(status: HttpStatusCode, body: String) = MockEngine { req ->
    if (req.url.toString().endsWith("/.well-known/openid-configuration")) respond(discovery, HttpStatusCode.OK, json)
    else respond(body, status, json)
  }

  @Test
  fun aDisabledUserNeedsTwoRefusalsTenMinutesApart() = runTest {
    var now = 5_000_000L
    var revoked = 0
    val (session, store) = makeSession(refusing(HttpStatusCode.BadRequest, """{"error":"invalid_grant","error_description":"User disabled"}"""), RevocationWatch(Mem(), { now }), { now }) { revoked++ }
    assertNull(session.accessToken())
    assertEquals("first sighting: nothing happens", 0, revoked)
    assertTrue("the tokens stay for the second look", session.isSignedIn)
    now += 11 * 60_000
    assertNull(session.accessToken())
    assertEquals(1, revoked)
    assertFalse(session.isSignedIn)
    assertNull(store.load())
  }

  @Test
  fun anIdleSessionOnAManagedPhoneJustSignsOut() = runTest {
    var revoked = 0
    val now = 5_000_000L
    val (session, _) = makeSession(refusing(HttpStatusCode.BadRequest, """{"error":"invalid_grant","error_description":"Session not active"}"""), RevocationWatch(Mem(), { now }), { now }) { revoked++ }
    assertNull(session.accessToken())
    assertFalse(session.isSignedIn)
    assertEquals(0, revoked)
  }

  @Test
  fun aServerFaultOrRateLimitNeverCounts() = runTest {
    for (status in listOf(HttpStatusCode.TooManyRequests, HttpStatusCode.InternalServerError, HttpStatusCode.ServiceUnavailable, HttpStatusCode.RequestTimeout)) {
      var revoked = 0
      val now = 5_000_000L
      val mem = Mem()
      val (session, _) = makeSession(refusing(status, """{"error":"invalid_grant","error_description":"User disabled"}"""), RevocationWatch(mem, { now }), { now }) { revoked++ }
      session.accessToken()
      assertEquals(status.toString(), 0, revoked)
      assertNull(status.toString(), mem.sighting)
      assertTrue(session.isSignedIn)
    }
  }

  @Test
  fun beingOfflineNeverCounts() = runTest {
    var revoked = 0
    val now = 5_000_000L
    val mem = Mem()
    val engine = MockEngine { throw IOException("no network") }
    val (session, _) = makeSession(engine, RevocationWatch(mem, { now }), { now }) { revoked++ }
    runCatching { session.accessToken() }
    assertEquals(0, revoked)
    assertNull(mem.sighting)
    assertTrue(session.isSignedIn)
  }

  @Test
  fun thePortalNamingTheAccountTwiceConfirms() = runTest {
    var now = 5_000_000L
    var revoked = 0
    val engine = MockEngine { respondError(HttpStatusCode.InternalServerError) }
    val (session, _) = makeSession(engine, RevocationWatch(Mem(), { now }), { now }) { revoked++ }
    session.noteResponse(401, "account_disabled")
    assertEquals(0, revoked)
    now += 11 * 60_000
    session.noteResponse(401, "account_disabled")
    assertEquals(1, revoked)
    assertFalse(session.isSignedIn)
  }

  @Test
  fun aGoodAnswerBetweenForgetsTheFirstSighting() = runTest {
    var now = 5_000_000L
    var revoked = 0
    val (session, _) = makeSession(MockEngine { respondError(HttpStatusCode.InternalServerError) }, RevocationWatch(Mem(), { now }), { now }) { revoked++ }
    session.noteResponse(401, "account_disabled")
    session.noteResponse(200, null)
    now += 11 * 60_000
    session.noteResponse(401, "account_disabled")
    assertEquals("the account was fine in between", 0, revoked)
  }

  @Test
  fun signingOutForgetsTheFirstSighting() = runTest {
    var now = 5_000_000L
    var revoked = 0
    val mem = Mem()
    val (session, _) = makeSession(MockEngine { respondError(HttpStatusCode.InternalServerError) }, RevocationWatch(mem, { now }), { now }) { revoked++ }
    session.noteResponse(401, "account_disabled")
    assertEquals(Sighting(now, "u1|$issuer"), mem.sighting)
    session.signOut()
    assertNull(mem.sighting)
    // Months later the same person is signed in again and a single signal arrives: a first sighting, not a confirmation.
    now += 90L * 24 * 60 * 60_000
    val (again, _) = makeSession(MockEngine { respondError(HttpStatusCode.InternalServerError) }, RevocationWatch(mem, { now }), { now }) { revoked++ }
    again.noteResponse(401, "account_disabled")
    assertEquals(0, revoked)
    assertEquals(Sighting(now, "u1|$issuer"), mem.sighting)
  }

  @Test
  fun withoutTheSwitchNothingIsWatched() = runTest {
    var revoked = 0
    val (session, _) = makeSession(MockEngine { respondError(HttpStatusCode.InternalServerError) }, null, { 5_000_000L }) { revoked++ }
    session.noteResponse(401, "account_disabled")
    session.noteResponse(401, "account_disabled")
    assertEquals(0, revoked)
    assertTrue(session.isSignedIn)
  }
}
