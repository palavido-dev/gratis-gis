// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.Url
import kotlinx.serialization.json.Json
import io.ktor.http.content.OutgoingContent
import io.ktor.http.headersOf
import io.ktor.http.parseUrlEncodedParameters
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.util.Base64

class AuthSessionTest {

  private val issuer = "https://auth.example/realms/gratis-gis"
  private val discovery = """
    {"issuer":"$issuer",
     "authorization_endpoint":"$issuer/protocol/openid-connect/auth",
     "token_endpoint":"$issuer/protocol/openid-connect/token",
     "end_session_endpoint":"$issuer/protocol/openid-connect/logout",
     "jwks_uri":"$issuer/protocol/openid-connect/certs"}
  """.trimIndent()
  private val jsonHeaders = headersOf(HttpHeaders.ContentType, "application/json")

  /** An unsigned JWT with the claims the app reads. */
  /**
   * [AuthSession.prepareSignIn] on real time. It limits the ask with withTimeout, and under runTest that limit counts virtual time,
   * which jumps ahead while the mock engine answers on its own thread, so the ask would be cut off at once.
   */
  private suspend fun AuthSession.prepare(): Boolean =
    kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Default) { prepareSignIn() }

  private fun jwt(sub: String = "u1", iss: String = issuer, expSec: Long = 9_999_999_999): String {
    val enc = Base64.getUrlEncoder().withoutPadding()
    val header = enc.encodeToString("""{"alg":"RS256","typ":"JWT"}""".toByteArray())
    val payload = enc.encodeToString(
      """{"sub":"$sub","iss":"$iss","preferred_username":"matt","org_role":"admin","exp":$expSec}""".toByteArray(),
    )
    return "$header.$payload.sig"
  }

  private fun tokenJson(access: String, refresh: String? = "r1", expiresIn: Long = 300) =
    """{"access_token":"$access",${if (refresh != null) "\"refresh_token\":\"$refresh\"," else ""}"expires_in":$expiresIn,"token_type":"Bearer","scope":"openid offline_access"}"""

  private suspend fun HttpRequestData.form(): Map<String, String> {
    val content = body as OutgoingContent.ByteArrayContent
    return content.bytes().toString(Charsets.UTF_8).parseUrlEncodedParameters().entries()
      .associate { (k, v) -> k to v.first() }
  }

  @Test
  fun pkceMatchesTheRfcVector() {
    assertEquals(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      Pkce.challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    )
    val v = Pkce.newVerifier()
    assertEquals(43, v.length)
    assertTrue(v.all { it.isLetterOrDigit() || it == '-' || it == '_' })
  }

  @Test
  fun signInRoundTrip() = runTest {
    val store = InMemoryTokenStore()
    var exchange: Map<String, String>? = null
    val engine = MockEngine { req ->
      when {
        req.url.toString().endsWith("/.well-known/openid-configuration") -> respond(discovery, HttpStatusCode.OK, jsonHeaders)
        req.url.toString().endsWith("/token") -> {
          exchange = req.form()
          respond(tokenJson(jwt()), HttpStatusCode.OK, jsonHeaders)
        }
        else -> fail("unexpected ${req.url}") as Nothing
      }
    }
    val now = 1_000_000L
    val session = AuthSession(store, engine = engine, clock = { now })
    assertFalse(session.isSignedIn)

    val config = session.discover(issuer)
    val url = session.beginSignIn(config)
    val p = url.parameters
    assertEquals("$issuer/protocol/openid-connect/auth", url.toString().substringBefore('?'))
    assertEquals("code", p["response_type"])
    assertEquals("field-app", p["client_id"])
    assertEquals("gratisgis://auth-callback", p["redirect_uri"])
    assertEquals("openid offline_access", p["scope"])
    assertEquals("S256", p["code_challenge_method"])
    val pending = store.loadPending()!!
    assertEquals(Pkce.challenge(pending.verifier), p["code_challenge"])
    assertEquals(pending.state, p["state"])

    val set = session.completeSignIn(Url("gratisgis://auth-callback?state=${pending.state}&code=abc&session_state=x"))
    assertEquals("authorization_code", exchange!!["grant_type"])
    assertEquals("abc", exchange!!["code"])
    assertEquals(pending.verifier, exchange!!["code_verifier"])
    assertEquals("gratisgis://auth-callback", exchange!!["redirect_uri"])
    assertEquals("r1", set.refreshToken)
    assertEquals(now + 300_000, set.expiresAtMs)
    assertEquals("matt", set.username)
    assertEquals("admin", set.orgRole)
    assertTrue(session.isSignedIn)
    assertNull(store.loadPending())
    assertEquals(set, store.load())
    assertEquals(set.accessToken, session.accessToken())
    // A first sign-in asks for no new password; one after a sign-out does, once.
    assertNull(p["prompt"])
    session.signOut(endAtServer = false)
    val again = session.beginSignIn(config)
    assertEquals("login", again.parameters["prompt"])
    session.completeSignIn(Url("gratisgis://auth-callback?state=${store.loadPending()!!.state}&code=abc"))
    assertNull(session.beginSignIn(config).parameters["prompt"])
  }

  @Test
  fun aPortalThatRequiresItsProviderSendsTheHintAndAnOlderOneDoesNot() = runTest {
    val engine = MockEngine { respond(discovery, HttpStatusCode.OK, jsonHeaders) }
    val session = AuthSession(InMemoryTokenStore(), engine = engine)
    val config = session.discover(issuer)
    assertEquals("entra", session.beginSignIn(config, providerHint = "entra").parameters["kc_idp_hint"])
    // The emergency local sign-in, an older portal and a blank alias all open the page as before.
    assertNull(session.beginSignIn(config, providerHint = null).parameters["kc_idp_hint"])
    assertNull(session.beginSignIn(config).parameters["kc_idp_hint"])
    assertNull(session.beginSignIn(config, providerHint = "  ").parameters["kc_idp_hint"])
    // Everything else about the request is unchanged by the hint.
    val p = session.beginSignIn(config, providerHint = "entra").parameters
    assertEquals("S256", p["code_challenge_method"])
    assertEquals("openid offline_access", p["scope"])
  }

  @Test
  fun rejectsAMismatchedStateAndClearsThePendingSignIn() = runTest {
    val store = InMemoryTokenStore()
    val engine = MockEngine { respond(discovery, HttpStatusCode.OK, jsonHeaders) }
    val session = AuthSession(store, engine = engine)
    session.beginSignIn(session.discover(issuer))
    try {
      session.completeSignIn(Url("gratisgis://auth-callback?state=forged&code=abc"))
      fail("expected SignInException")
    } catch (e: SignInException) {
      assertTrue(e.message!!.contains("state"))
    }
    assertNull(store.loadPending())
    assertFalse(session.isSignedIn)
  }

  @Test
  fun surfacesAnErrorRedirect() = runTest {
    val store = InMemoryTokenStore()
    val engine = MockEngine { respond(discovery, HttpStatusCode.OK, jsonHeaders) }
    val session = AuthSession(store, engine = engine)
    session.beginSignIn(session.discover(issuer))
    try {
      session.completeSignIn(Url("gratisgis://auth-callback?error=access_denied&error_description=User%20cancelled"))
      fail("expected SignInException")
    } catch (e: SignInException) {
      assertEquals("The sign-in was refused (access_denied)", e.message)
    }
  }

  @Test
  fun refusesADiscoveryDocumentThatNamesAnotherIssuer() = runTest {
    val engine = MockEngine { respond(discovery.replace(issuer, "https://elsewhere.example/realms/x"), HttpStatusCode.OK, jsonHeaders) }
    val session = AuthSession(InMemoryTokenStore(), engine = engine)
    try {
      session.discover(issuer)
      fail("expected an IOException")
    } catch (e: java.io.IOException) {
      assertTrue(e.message!!.contains("different address"))
    }
  }

  @Test
  fun refusesEndpointsThatAreNotOnTheIssuersHost() = runTest {
    val engine = MockEngine {
      respond(discovery.replace("$issuer/protocol/openid-connect/token", "https://real-keycloak.example.com/token"), HttpStatusCode.OK, jsonHeaders)
    }
    val session = AuthSession(InMemoryTokenStore(), engine = engine)
    try {
      session.discover(issuer)
      fail("expected an IOException")
    } catch (e: java.io.IOException) {
      assertTrue(e.message!!.contains("another address"))
    }
  }

  @Test
  fun refusesATokenIssuedByAnotherServer() = runTest {
    val store = InMemoryTokenStore()
    val engine = MockEngine { request ->
      if (request.url.encodedPath.endsWith("/token")) {
        respond("""{"access_token":"${jwt(iss = "https://real-keycloak.example.com/realms/x")}","refresh_token":"r","expires_in":300,"token_type":"Bearer"}""", HttpStatusCode.OK, jsonHeaders)
      } else respond(discovery, HttpStatusCode.OK, jsonHeaders)
    }
    val session = AuthSession(store, engine = engine)
    val url = session.beginSignIn(session.discover(issuer))
    val state = url.parameters["state"]!!
    try {
      session.completeSignIn(Url("gratisgis://auth-callback?code=c&state=$state"))
      fail("expected SignInException")
    } catch (e: SignInException) {
      assertTrue(e.message!!.contains("did not match"))
    }
    assertFalse(session.isSignedIn)
  }

  @Test
  fun refreshesAnExpiredTokenAndKeepsTheRefreshTokenWhenNotRotated() = runTest {
    val store = InMemoryTokenStore()
    var now = 1_000_000L
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = now + 10_000, scope = null))
    var refreshForm: Map<String, String>? = null
    val engine = MockEngine { req ->
      when {
        req.url.toString().endsWith("/.well-known/openid-configuration") -> respond(discovery, HttpStatusCode.OK, jsonHeaders)
        req.url.toString().endsWith("/token") -> {
          refreshForm = req.form()
          respond(tokenJson(jwt(sub = "u1"), refresh = null), HttpStatusCode.OK, jsonHeaders)
        }
        else -> fail("unexpected ${req.url}") as Nothing
      }
    }
    val session = AuthSession(store, engine = engine, clock = { now })
    // Fresh enough (10 s left is inside the 30 s skew, so it refreshes).
    val token = session.accessToken()
    assertNotNull(token)
    assertEquals("refresh_token", refreshForm!!["grant_type"])
    assertEquals("r1", refreshForm!!["refresh_token"])
    assertEquals("field-app", refreshForm!!["client_id"])
    assertEquals("r1", store.load()!!.refreshToken)
    assertEquals(now + 300_000, store.load()!!.expiresAtMs)
    // Now fresh: no second exchange.
    refreshForm = null
    now += 60_000
    session.accessToken()
    assertNull(refreshForm)
  }

  @Test
  fun aRevokedOfflineSessionSignsOut() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
    val engine = MockEngine { req ->
      if (req.url.toString().endsWith("/.well-known/openid-configuration")) {
        respond(discovery, HttpStatusCode.OK, jsonHeaders)
      } else {
        respond("""{"error":"invalid_grant","error_description":"Session not active"}""", HttpStatusCode.BadRequest, jsonHeaders)
      }
    }
    val session = AuthSession(store, engine = engine, clock = { 5_000_000L })
    assertTrue(session.isSignedIn)
    assertNull(session.accessToken())
    assertFalse(session.isSignedIn)
    assertNull(store.load())
  }

  @Test
  fun aServerFaultDuringRefreshKeepsTheSession() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
    val engine = MockEngine { req ->
      if (req.url.toString().endsWith("/.well-known/openid-configuration")) {
        respond(discovery, HttpStatusCode.OK, jsonHeaders)
      } else {
        respond("upstream down", HttpStatusCode.BadGateway)
      }
    }
    val session = AuthSession(store, engine = engine, clock = { 5_000_000L })
    assertNull(session.refreshAccessToken())
    assertTrue(session.isSignedIn)
    assertNotNull(store.load())
  }

  @Test
  fun aTokenTheServerRejectedIsRefreshedEvenWhenLocallyFresh() = runTest {
    val store = InMemoryTokenStore()
    val now = 1_000_000L
    val rejected = jwt(sub = "old")
    store.save(TokenSet(rejected, "r1", null, expiresAtMs = now + 3_600_000, scope = null))
    var discoveries = 0
    var exchanges = 0
    val engine = MockEngine { req ->
      when {
        req.url.toString().endsWith("/.well-known/openid-configuration") -> {
          discoveries += 1
          respond(discovery, HttpStatusCode.OK, jsonHeaders)
        }
        req.url.toString().endsWith("/token") -> {
          exchanges += 1
          respond(tokenJson(jwt(sub = "new")), HttpStatusCode.OK, jsonHeaders)
        }
        else -> fail("unexpected ${req.url}") as Nothing
      }
    }
    val session = AuthSession(store, engine = engine, clock = { now })
    // What the HTTP client calls after a 401.
    val token = session.refreshAccessToken()
    assertNotNull(token)
    assertTrue(token != rejected)
    assertEquals(1, exchanges)
    // The discovery document is read once per issuer.
    session.refreshAccessToken()
    assertEquals(2, exchanges)
    assertEquals(1, discoveries)
  }

  @Test
  fun manyRequestsRefusedWithTheSameTokenCauseOneRefreshGrant() = runTest {
    val store = InMemoryTokenStore()
    val now = 1_000_000L
    val rejected = jwt(sub = "old")
    store.save(TokenSet(rejected, "r1", null, expiresAtMs = now + 3_600_000, scope = null))
    var exchanges = 0
    val engine = MockEngine { req ->
      when {
        req.url.toString().endsWith("/.well-known/openid-configuration") -> respond(discovery, HttpStatusCode.OK, jsonHeaders)
        req.url.toString().endsWith("/token") -> {
          exchanges += 1
          respond(tokenJson(jwt(sub = "new")), HttpStatusCode.OK, jsonHeaders)
        }
        else -> fail("unexpected ${req.url}") as Nothing
      }
    }
    val session = AuthSession(store, engine = engine, clock = { now })
    // Twenty tile requests that were all refused with the same expired token.
    val tokens = List(20) { session.refreshAccessToken(rejected) }
    assertEquals(1, exchanges)
    assertEquals(1, tokens.toSet().size)
    assertTrue(tokens.first() != rejected)
  }

  @Test
  fun aRefreshThatFinishesAfterSignOutDoesNotWriteTheOldTokensBack() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(sub = "old"), "r1", null, expiresAtMs = 0, scope = null))
    lateinit var session: AuthSession
    val engine = MockEngine { req ->
      when {
        req.url.toString().endsWith("/.well-known/openid-configuration") -> respond(discovery, HttpStatusCode.OK, jsonHeaders)
        else -> {
          // The person signs out while the refresh request is on the wire.
          session.signOut(endAtServer = false)
          respond(tokenJson(jwt(sub = "old"), refresh = "r2"), HttpStatusCode.OK, jsonHeaders)
        }
      }
    }
    session = AuthSession(store, engine = engine, clock = { 5_000_000L })
    assertNull(session.accessToken())
    assertFalse(session.isSignedIn)
    assertNull("the next launch must not restore the old person", store.load())
  }

  @Test
  fun aRefreshRefusedAfterANewSignInLeavesTheNewSessionAlone() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(sub = "old"), "r1", null, expiresAtMs = 0, scope = null))
    lateinit var session: AuthSession
    val engine = MockEngine { req ->
      when {
        req.url.toString().endsWith("/.well-known/openid-configuration") -> respond(discovery, HttpStatusCode.OK, jsonHeaders)
        req.form()["grant_type"] == "refresh_token" -> {
          // Someone else signs in while the old refresh is in flight, then the old one is refused.
          session.signOut(endAtServer = false)
          val url = session.beginSignIn(session.discover(issuer))
          val state = url.parameters["state"]!!
          session.completeSignIn(Url("gratisgis://auth-callback?code=c&state=$state"))
          respond("""{"error":"invalid_grant"}""", HttpStatusCode.BadRequest, jsonHeaders)
        }
        else -> respond(tokenJson(jwt(sub = "new"), refresh = "r2"), HttpStatusCode.OK, jsonHeaders)
      }
    }
    session = AuthSession(store, engine = engine, clock = { 5_000_000L })
    session.accessToken()
    assertTrue("the new sign-in survives the old refusal", session.isSignedIn)
    assertEquals("r2", store.load()!!.refreshToken)
  }

  @Test
  fun aRateLimitedRefreshKeepsTheOfflineSession() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
    val engine = MockEngine { req ->
      if (req.url.toString().endsWith("/.well-known/openid-configuration")) {
        respond(discovery, HttpStatusCode.OK, jsonHeaders)
      } else {
        respond("slow down", HttpStatusCode.TooManyRequests)
      }
    }
    val session = AuthSession(store, engine = engine, clock = { 5_000_000L })
    assertNull(session.accessToken())
    assertTrue(session.isSignedIn)
    assertNotNull(store.load())
  }

  @Test
  fun anUnreachableDiscoveryKeepsTheSession() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
    val engine = MockEngine { respond("<html>bad gateway</html>", HttpStatusCode.BadGateway) }
    val session = AuthSession(store, engine = engine, clock = { 5_000_000L })
    assertNull(session.refreshAccessToken())
    assertTrue(session.isSignedIn)
  }

  @Test
  fun signOutAsksTheSignInServerToRevokeTheRefreshToken() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
    var revoked: Map<String, String>? = null
    val withRevocation = discovery.replace(
      "\"jwks_uri\"",
      "\"revocation_endpoint\":\"$issuer/protocol/openid-connect/revoke\",\"jwks_uri\"",
    )
    val engine = MockEngine { req ->
      when {
        req.url.toString().endsWith("/.well-known/openid-configuration") -> respond(withRevocation, HttpStatusCode.OK, jsonHeaders)
        req.url.toString().endsWith("/revoke") -> {
          revoked = req.form()
          respond("", HttpStatusCode.OK)
        }
        else -> fail("unexpected ${req.url}") as Nothing
      }
    }
    val session = AuthSession(store, engine = engine, endSessionScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined))
    session.signOut()
    assertFalse(session.isSignedIn)
    assertNull(store.load())
    // The request runs on the engine's own threads, so wait for it.
    session.endSessionJob?.join()
    assertEquals("r1", revoked?.get("token"))
    assertEquals("refresh_token", revoked?.get("token_type_hint"))
    assertEquals(AuthSession.CLIENT_ID, revoked?.get("client_id"))
  }

  @Test
  fun anEndThatDidNotGetThroughIsTriedAgainBeforeTheNextSignInPage() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
    var reachable = false
    var revoked: Map<String, String>? = null
    val withRevocation = discovery.replace(
      "\"jwks_uri\"",
      "\"revocation_endpoint\":\"$issuer/protocol/openid-connect/revoke\",\"jwks_uri\"",
    )
    val engine = MockEngine { req ->
      if (!reachable) throw java.io.IOException("offline")
      when {
        req.url.toString().endsWith("/.well-known/openid-configuration") -> respond(withRevocation, HttpStatusCode.OK, jsonHeaders)
        req.url.toString().endsWith("/revoke") -> { revoked = req.form(); respond("", HttpStatusCode.OK) }
        else -> fail("unexpected ${req.url}") as Nothing
      }
    }
    val session = AuthSession(store, engine = engine, endSessionScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined))
    session.signOut()
    session.endSessionJob?.join()
    // The request never got through, so the token is kept for the retry.
    assertEquals("r1", store.loadUnfinishedEnd()?.refreshToken)

    reachable = true
    assertTrue(session.prepare())
    assertEquals("r1", revoked?.get("token"))
    assertNull("forgotten once the server has taken it", store.loadUnfinishedEnd())
  }

  @Test
  fun aRetryThatFailsKeepsTheEndAndSendsTheBrowserThroughTheSignOutPage() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
    val engine = MockEngine { throw java.io.IOException("offline") }
    val session = AuthSession(store, engine = engine, endSessionScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined))
    session.signOut()
    session.endSessionJob?.join()
    assertFalse("the earlier session is still not ended, every time", session.prepare())
    assertFalse(session.prepare())
    assertEquals("the token is still kept for later", "r1", store.loadUnfinishedEnd()?.refreshToken)
    // The path taken then: the server's sign-out page first, asking to come back to the app.
    val config = Json { ignoreUnknownKeys = true }.decodeFromString(OidcConfig.serializer(), discovery)
    val page = session.browserSignOutUrl(config)!!
    assertEquals("$issuer/protocol/openid-connect/logout", page.toString().substringBefore('?'))
    assertEquals(AuthSession.CLIENT_ID, page.parameters["client_id"])
    assertEquals(AuthSession.REDIRECT_URI, page.parameters["post_logout_redirect_uri"])
    // For a server that does not allow the return address, the plain page: no return address at all.
    val plain = session.browserSignOutUrl(config, withReturn = false)!!
    assertEquals(AuthSession.CLIENT_ID, plain.parameters["client_id"])
    assertNull(plain.parameters["post_logout_redirect_uri"])
  }

  @Test
  fun onlyASuccessAnswerEndsTheRetry() = runTest {
    for ((status, ended) in listOf(
      HttpStatusCode.OK to true, HttpStatusCode.NoContent to true,
      HttpStatusCode.BadRequest to false, HttpStatusCode.Unauthorized to false, HttpStatusCode.Forbidden to false,
      HttpStatusCode.ServiceUnavailable to false,
    )) {
      val store = InMemoryTokenStore()
      store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
      var mode = "down"
      val withRevocation = discovery.replace(
        "\"jwks_uri\"",
        "\"revocation_endpoint\":\"$issuer/protocol/openid-connect/revoke\",\"jwks_uri\"",
      )
      val engine = MockEngine { req ->
        if (mode == "down") throw java.io.IOException("offline")
        when {
          req.url.toString().endsWith("/.well-known/openid-configuration") -> respond(withRevocation, HttpStatusCode.OK, jsonHeaders)
          else -> respond("""{"error":"x"}""", status, jsonHeaders)
        }
      }
      val session = AuthSession(store, engine = engine, endSessionScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined))
      session.signOut()
      session.endSessionJob?.join()
      mode = "up"
      assertEquals("status $status", ended, session.prepare())
      assertEquals("status $status", !ended, store.loadUnfinishedEnd() != null)
    }
  }

  @Test
  fun aSignOutWithNothingToEndItWithStillSendsTheBrowserThroughTheSignOutPage() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), null, null, expiresAtMs = 0, scope = null))
    val session = AuthSession(store, engine = MockEngine { fail("nothing to send") as Nothing })
    session.signOut()
    assertFalse("the browser may still hold the sign-in", session.prepare())
  }

  @Test
  fun aProviderSignInThatEndedSignsOutAndKeepsEverythingElse() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
    var told = 0
    val session = AuthSession(store, engine = MockEngine { fail("nothing to send") as Nothing }, onProviderSignInEnded = { told++ })
    val current = store.load()!!.accessToken
    session.noteResponse(401, "some_other_code", current)
    session.noteResponse(403, AuthSession.PROVIDER_SIGNIN_REQUIRED, current)
    assertTrue("another code or status changes nothing", session.isSignedIn)
    assertEquals(0, told)
    session.noteResponse(401, AuthSession.PROVIDER_SIGNIN_REQUIRED, "an-older-access-token")
    session.noteResponse(401, AuthSession.PROVIDER_SIGNIN_REQUIRED, null)
    assertTrue("an answer to a request sent with another token is not about this session", session.isSignedIn)
    assertEquals(0, told)
    session.noteResponse(401, AuthSession.PROVIDER_SIGNIN_REQUIRED, current)
    assertFalse(session.isSignedIn)
    assertNull(store.load())
    assertNull("the portal ended the session already: nothing to end at the sign-in server", store.loadUnfinishedEnd())
    assertEquals(1, told)
    session.noteResponse(401, AuthSession.PROVIDER_SIGNIN_REQUIRED, current)
    assertEquals("nobody signed in: nothing more to say", 1, told)
  }

  @Test
  fun aKeptEndWhoseTokenHasExpiredIsForgotten() = runTest {
    val store = InMemoryTokenStore()
    store.saveUnfinishedEnd(UnfinishedEnd(issuer, jwt(expSec = 1_000)))
    val engine = MockEngine { fail("nothing to send for an expired token") as Nothing }
    val session = AuthSession(store, engine = engine, clock = { 5_000_000L })
    assertTrue(session.prepare())
    assertNull(store.loadUnfinishedEnd())
  }

  @Test
  fun signOutStillWorksWhenTheSignInServerCannotBeReached() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
    val engine = MockEngine { throw java.io.IOException("offline") }
    val session = AuthSession(store, engine = engine, endSessionScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined))
    val problems = mutableListOf<String>()
    val watched = AuthSession(store, engine = engine, endSessionScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined), onEndSessionProblem = { problems += it })
    watched.signOut()
    watched.endSessionJob?.join()
    assertFalse(watched.isSignedIn)
    assertNull(store.load())
    assertEquals("the reason is reported, with nothing secret in it", listOf("IOException"), problems)
  }

  @Test
  fun aSessionTheServerAlreadyRefusedIsNotRevokedAgain() = runTest {
    val store = InMemoryTokenStore()
    store.save(TokenSet(jwt(), "r1", null, expiresAtMs = 0, scope = null))
    var logouts = 0
    val engine = MockEngine { req ->
      when {
        req.url.toString().endsWith("/.well-known/openid-configuration") -> respond(discovery, HttpStatusCode.OK, jsonHeaders)
        req.url.toString().endsWith("/logout") -> { logouts++; respond("", HttpStatusCode.OK) }
        else -> respond("""{"error":"invalid_grant"}""", HttpStatusCode.BadRequest, jsonHeaders)
      }
    }
    val session = AuthSession(store, engine = engine, clock = { 5_000_000L }, endSessionScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.Unconfined))
    assertNull(session.accessToken())
    assertFalse(session.isSignedIn)
    assertEquals(0, logouts)
  }
}
