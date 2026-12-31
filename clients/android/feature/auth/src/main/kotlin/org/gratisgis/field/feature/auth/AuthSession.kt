// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import io.ktor.client.HttpClient
import io.ktor.client.call.body
import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.client.request.forms.submitForm
import io.ktor.client.request.get
import io.ktor.client.statement.bodyAsText
import io.ktor.http.URLBuilder
import io.ktor.http.Url
import io.ktor.http.parameters
import io.ktor.serialization.kotlinx.json.json
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import org.gratisgis.field.core.network.TokenProvider

/**
 * The sign-in state machine, with no Android in it so it runs under
 * JUnit against a mock token endpoint. The Android side (Custom Tab
 * launch, redirect activity) is in [AuthLauncher] and
 * [AuthCallbackActivity].
 *
 * Flow: [beginSignIn] builds the authorization URL and remembers the
 * verifier; the host opens it; the redirect comes back through
 * [completeSignIn]; afterwards [accessToken] serves the access token
 * and refreshes it on demand, and the Ktor Auth plugin in
 * :core:network calls [refreshAccessToken] on a 401.
 */
class AuthSession(
  private val store: TokenStore,
  private val clientId: String = CLIENT_ID,
  private val redirectUri: String = REDIRECT_URI,
  engine: HttpClientEngine = OkHttp.create(),
  private val clock: () -> Long = System::currentTimeMillis,
  /**
   * Set only on a managed phone that asked for clearing (see [ManagedConfig.clearsOnRevoke]). Without it nothing here
   * changes: a refused refresh signs the person out and nothing is cleared.
   */
  private val revocation: RevocationWatch? = null,
  /** Called once, when the portal has confirmed twice that the account was removed. The session is signed out after it. */
  private val onRevoked: () -> Unit = {},
  /** Where the best-effort end of the sign-in server's session runs after a sign-out. Tests pass their own. */
  private val endSessionScope: kotlinx.coroutines.CoroutineScope =
    kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.IO),
  /** Told why ending the server session did not happen: a short reason with no token and no address in it. */
  private val onEndSessionProblem: (String) -> Unit = {},
  /** Called after the portal said the person's provider sign-in has ended and the phone was signed out because of it. */
  private val onProviderSignInEnded: () -> Unit = {},
) : TokenProvider {

  private val json = Json { ignoreUnknownKeys = true }
  private val http = HttpClient(engine) {
    install(ContentNegotiation) { json(json) }
    install(HttpTimeout) { requestTimeoutMillis = 20_000 }
    expectSuccess = false
  }
  private val refreshLock = Mutex()

  /**
   * Guards every write of the stored tokens. Sign-out and a new sign-in do not take [refreshLock]
   * (they must not wait on the network), so a refresh checks under this lock that the session it
   * refreshed is still the current one before it writes.
   */
  private val stateLock = Any()

  /** Called with the new person's user id after a sign-in is verified and before its tokens are stored. */
  @Volatile
  var beforeSignIn: ((String?) -> Unit)? = null

  private val _tokens = MutableStateFlow(store.load())

  /** Null when signed out. */
  val tokens: StateFlow<TokenSet?> = _tokens

  val isSignedIn: Boolean get() = _tokens.value != null

  private val discovered = java.util.concurrent.ConcurrentHashMap<String, OidcConfig>()

  /**
   * Fetch and cache the issuer's discovery document. Only a successful
   * read is cached. A failed one throws [java.io.IOException] rather
   * than a parse error from an HTML error page.
   */
  suspend fun discover(issuer: String): OidcConfig {
    val key = issuer.trimEnd('/')
    discovered[key]?.let { return it }
    val response = http.get("$key/.well-known/openid-configuration")
    if (response.status.value >= 400) {
      throw java.io.IOException("Discovery returned HTTP ${response.status.value}")
    }
    val config = response.body<OidcConfig>()
    // The document must be about the server that was asked, or a portal could point at someone else's sign-in page.
    if (config.issuer.trimEnd('/') != key) throw java.io.IOException("The sign-in server answered for a different address")
    // The pages the person types a password into, and the address the code is traded at, must be the issuer's own.
    // Otherwise a portal could name an issuer on its own host and point the endpoints at someone else's server.
    for (endpoint in listOfNotNull(config.authorizationEndpoint, config.tokenEndpoint, config.endSessionEndpoint, config.revocationEndpoint)) {
      if (!SignInTrust.sameOrigin(key, endpoint)) throw java.io.IOException("The sign-in server points at another address")
    }
    discovered[key] = config
    return config
  }

  /**
   * Build the URL to open in the browser and persist what the redirect
   * will need. Requests `offline_access` so the refresh token is a
   * Keycloak offline session (30 days idle, per infra/keycloak). [providerHint] is the alias the portal
   * requires (`auth.providerOnly` in its info); null for a portal that does not require one, and for the
   * emergency local sign-in.
   */
  fun beginSignIn(config: OidcConfig, providerHint: String? = null): Url {
    val verifier = Pkce.newVerifier()
    val state = Pkce.newState()
    store.savePending(PendingSignIn(verifier = verifier, state = state, issuer = config.issuer))
    return URLBuilder(config.authorizationEndpoint).apply {
      parameters.append("response_type", "code")
      parameters.append("client_id", clientId)
      parameters.append("redirect_uri", redirectUri)
      parameters.append("scope", SCOPES)
      parameters.append("state", state)
      parameters.append("code_challenge", Pkce.challenge(verifier))
      parameters.append("code_challenge_method", "S256")
      // After a sign-out the browser may still hold the last person's sign-in cookie: ask for the password again once.
      if (store.loadFreshLogin()) parameters.append("prompt", "login")
      // The organization requires its identity provider: go straight there instead of showing a password form.
      providerHint?.trim()?.takeIf { it.isNotEmpty() }?.let { parameters.append("kc_idp_hint", it) }
    }.build()
  }

  /**
   * Handle the redirect. Verifies `state` against the pending sign-in,
   * exchanges the code with the verifier, stores the tokens. Throws
   * [SignInException] on any refusal; the pending record is cleared
   * either way so a stale redirect cannot be replayed.
   */
  suspend fun completeSignIn(redirect: Url): TokenSet {
    val pending = store.loadPending() ?: throw SignInException("No sign-in in progress")
    store.savePending(null)
    endUnknown = false
    val params = redirect.parameters
    params["error"]?.let { err ->
      // The text comes from whoever fired the redirect, so it is not shown.
      throw SignInException("The sign-in was refused ($err)")
    }
    val state = params["state"] ?: throw SignInException("Redirect carried no state")
    if (state != pending.state) throw SignInException("Redirect state did not match")
    val code = params["code"] ?: throw SignInException("Redirect carried no code")
    val config = discover(pending.issuer)
    val response = http.submitForm(
      url = config.tokenEndpoint,
      formParameters = parameters {
        append("grant_type", "authorization_code")
        append("client_id", clientId)
        append("redirect_uri", redirectUri)
        append("code", code)
        append("code_verifier", pending.verifier)
      },
    )
    if (response.status.value >= 400) {
      throw SignInException("Token exchange failed: ${describe(response.bodyAsText())}")
    }
    val set = TokenSet.from(response.body<TokenResponse>(), clock())
    // The token must come from the server the person confirmed.
    val issued = (set.accessClaims()?.get("iss") as? kotlinx.serialization.json.JsonPrimitive)?.content
    if (issued == null || issued.trimEnd('/') != pending.issuer.trimEnd('/')) {
      throw SignInException("The sign-in server did not match the one confirmed")
    }
    revocation?.clear()
    // Whatever the previous person had running (a track) ends before the new tokens are stored, not after.
    beforeSignIn?.invoke(set.subject)
    store.saveFreshLogin(false)
    synchronized(stateLock) {
      store.save(set)
      _tokens.value = set
    }
    return set
  }

  /**
   * Forget the session on the phone, then ask the sign-in server to end it as well so a copy of the refresh token
   * taken earlier stops working. The ask is best effort: it runs in the background with a short limit, never delays
   * the sign-out, and is skipped with no connection. Pass [endAtServer] false when the server already refused
   * the session or the account was removed.
   */
  fun signOut(endAtServer: Boolean = true) {
    endSessionJob = null
    val held = _tokens.value
    // Signing out ends the account's session, so a first sighting does not carry over to whoever signs in next.
    revocation?.clear()
    synchronized(stateLock) {
      store.clear()
      store.savePending(null)
      store.saveFreshLogin(true)
      _tokens.value = null
    }
    if (endAtServer && held != null) {
      val refresh = held.refreshToken
      val issuer = (held.accessClaims()?.get("iss") as? kotlinx.serialization.json.JsonPrimitive)?.content
      if (refresh == null || issuer == null) {
        // Nothing to end it with: the browser may still hold the person's sign-in, so the next page is not opened the usual way.
        endUnknown = true
        onEndSessionProblem("no refresh token or issuer")
      } else {
        // Kept until the server has taken it, so an end that never got through is tried again before the next sign-in page.
        store.saveUnfinishedEnd(UnfinishedEnd(issuer, refresh))
        endSessionJob = endSessionScope.launch { finishUnfinishedEnd() }
      }
    }
  }

  /** The background ask started by the latest sign-out, kept so a test can wait for it. */
  @Volatile
  internal var endSessionJob: kotlinx.coroutines.Job? = null

  /** Set when a sign-out had nothing to end the server session with. Cleared by the next completed sign-in. */
  @Volatile
  private var endUnknown = false

  /**
   * Before the sign-in page opens after a sign-out: finish ending the earlier session if that did not get through. True when
   * nothing of the earlier person is left at the sign-in server. False when it still could not be ended: the browser may then
   * still hold that person's sign-in, so the page must not be opened in the shared browser session (see [browserSignOutUrl]).
   */
  suspend fun prepareSignIn(): Boolean {
    if (store.loadUnfinishedEnd() == null) return !endUnknown
    return finishUnfinishedEnd()
  }

  /**
   * The sign-in server's own sign-out page, for a browser that cannot open the sign-in page privately. Opened in the tab first,
   * it ends whatever the browser still holds of the earlier person, then comes back to the app's sign-in address with no code. Null when the server
   * does not publish one. [withReturn] false asks for the plain page, for a server that does not allow the return address.
   */
  fun browserSignOutUrl(config: OidcConfig, withReturn: Boolean = true): Url? {
    val endpoint = config.endSessionEndpoint ?: return null
    return URLBuilder(endpoint).apply {
      parameters.append("client_id", clientId)
      // Without the return address the server accepts the page on any install, ends the browser's session and shows its own page.
      if (withReturn) parameters.append("post_logout_redirect_uri", redirectUri)
    }.build()
  }

  /**
   * Revoke the refresh token kept by the last sign-out at the sign-in server, giving up after [END_SESSION_LIMIT_MS]. The
   * token is forgotten only when the server answered with success (which includes a session that is already gone), or when
   * the token itself has expired. Any refusal may leave the session alive. Never throws; false when it did not finish.
   */
  internal suspend fun finishUnfinishedEnd(): Boolean {
    val end = store.loadUnfinishedEnd() ?: return true
    if (hasExpired(end.refreshToken)) {
      store.saveUnfinishedEnd(null)
      return true
    }
    try {
      kotlinx.coroutines.withTimeout(END_SESSION_LIMIT_MS) {
        val config = discover(end.issuer)
        val endpoint = config.revocationEndpoint ?: config.endSessionEndpoint
        if (endpoint == null) {
          onEndSessionProblem("no end-of-session address")
          return@withTimeout false
        }
        val response = http.submitForm(
          url = endpoint,
          formParameters = parameters {
            append("client_id", clientId)
            if (endpoint == config.revocationEndpoint) {
              append("token", end.refreshToken)
              append("token_type_hint", "refresh_token")
            } else {
              append("refresh_token", end.refreshToken)
            }
          },
        )
        val status = response.status.value
        // Only a success counts: the server also answers success for a session that is already gone. A refusal (a bad request,
        // a failed client check, a proxy) may leave the session alive, so it is kept and tried again.
        if (status in 200..299) {
          store.saveUnfinishedEnd(null)
          true
        } else {
          onEndSessionProblem("HTTP $status")
          false
        }
      }
    } catch (e: kotlinx.coroutines.CancellationException) {
      if (e is kotlinx.coroutines.TimeoutCancellationException) { onEndSessionProblem("timed out"); return false }
      throw e
    } catch (e: Exception) {
      // Offline, refused or slow: the phone is signed out either way. Only the kind of failure is reported.
      onEndSessionProblem(e::class.java.simpleName)
      return false
    }
    return store.loadUnfinishedEnd() == null
  }

  /** A refresh token that carries its own expiry and is past it cannot be used any more, so there is nothing to end. */
  private fun hasExpired(token: String): Boolean {
    val exp = (TokenSet.jwtClaims(token)?.get("exp") as? kotlinx.serialization.json.JsonPrimitive)?.content?.toLongOrNull() ?: return false
    return exp * 1000 <= clock()
  }

  override fun noteResponse(status: Int, code: String?, token: String?) {
    // The person's sign-in with their organization's provider ended. The account itself is fine, so this is not a removal:
    // a plain sign-out that keeps every unsent record, draft, photo and track, then the person signs in again as themselves.
    // The portal already ended the session, so there is nothing to end at the sign-in server.
    // Only when the request that was refused carried the access token held now: on a weak connection answers arrive late, and
    // one meant for the earlier session must not sign out someone who has just signed in again.
    if (status == 401 && code == PROVIDER_SIGNIN_REQUIRED) {
      val signedOut = synchronized(stateLock) {
        if (token == null || _tokens.value?.accessToken != token) false else { signOut(endAtServer = false); true }
      }
      if (signedOut) onProviderSignInEnded()
      return
    }
    val watch = revocation ?: return
    if (status in 200..299) {
      watch.clear()
    } else if (RevocationSignal.fromApi(status, code)) {
      val account = accountKey() ?: return
      confirmed(watch.signal(account))
    }
  }

  /** Who the signed-in session belongs to: the person and the sign-in server, so a sighting is only ever counted for them. */
  private fun accountKey(): String? {
    val t = _tokens.value ?: return null
    val sub = t.subject ?: return null
    val iss = (t.accessClaims()?.get("iss") as? kotlinx.serialization.json.JsonPrimitive)?.content ?: return null
    return "$sub|${iss.trimEnd('/')}"
  }

  private fun confirmed(outcome: RevocationWatch.Outcome) {
    if (outcome != RevocationWatch.Outcome.CONFIRMED) return
    try {
      onRevoked()
    } finally {
      signOut(endAtServer = false)
    }
  }

  override suspend fun accessToken(): String? {
    val current = _tokens.value ?: return null
    if (current.isFresh(clock())) return current.accessToken
    return refresh(rejected = null)
  }

  /**
   * Called by the HTTP client after a 401: the server refused the token
   * it was just sent, however fresh the local clock thinks it is (the
   * session was revoked, the realm key rotated, or the device clock is
   * behind). Handing that same token back kept the app on 401 until it
   * expired locally, so it is refreshed unless another caller already
   * replaced it.
   */
  override suspend fun refreshAccessToken(): String? =
    refresh(rejected = _tokens.value?.accessToken)

  override suspend fun refreshAccessToken(rejected: String?): String? = refresh(rejected)

  private suspend fun refresh(rejected: String?): String? = refreshLock.withLock {
    val current = _tokens.value ?: return null
    // Another caller may have refreshed while we waited for the lock.
    if (current.accessToken != rejected && current.isFresh(clock())) return current.accessToken
    val refresh = current.refreshToken ?: return signOutAndNull()
    val issuer = current.accessClaims()?.get("iss")?.let { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
      ?: return signOutAndNull()
    // Unreachable or broken discovery says nothing about the session.
    val config = try {
      discover(issuer)
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (e: Exception) {
      return null
    }
    val response = http.submitForm(
      url = config.tokenEndpoint,
      formParameters = parameters {
        append("grant_type", "refresh_token")
        append("client_id", clientId)
        append("refresh_token", refresh)
      },
    )
    val status = response.status.value
    val refusal = if (status == 401 || status == 400) response.bodyAsText() else ""
    if (revocation != null && RevocationSignal.fromRefresh(status, oauthError(refusal), oauthDescription(refusal))) {
      // The sign-in server says the user is disabled. Look twice before acting; the tokens stay until then.
      val account = accountKey() ?: return null
      confirmed(revocation.signal(account))
      return null
    }
    if (status == 401 || (status == 400 && oauthError(refusal) == "invalid_grant")) {
      // The offline session was revoked or idled out, or the client is
      // no longer accepted: the refresh token is dead. Only for the session that was refreshed: if the
      // person signed out or in as someone else meanwhile, that refusal is not about the new session.
      return if (signOutIfStill(refresh)) null else _tokens.value?.accessToken

    }
    if (status >= 400) {
      // A rate limit (429), a timeout (408), a 5xx or an unexpected
      // 400 says nothing about the grant. Discarding the 30 day
      // offline session over one would force an interactive sign-in,
      // which needs coverage. Keep the tokens and let the caller retry.
      return null
    }
    val r = response.body<TokenResponse>()
    val set = TokenSet.from(r, clock()).let {
      // Keycloak rotates refresh tokens only when configured to; keep
      // the old one when the response omits it.
      if (it.refreshToken == null) it.copy(refreshToken = refresh) else it
    }
    // A sign-out or a new sign-in while the request was in flight: writing now would put the old
    // person's tokens back, and the next launch would restore them.
    synchronized(stateLock) {
      if (_tokens.value?.refreshToken != refresh) return _tokens.value?.takeIf { it.isFresh(clock()) }?.accessToken
      store.save(set)
      _tokens.value = set
    }
    return set.accessToken
  }

  /** Sign out only when [refresh] is still the stored session's refresh token. */
  private fun signOutIfStill(refresh: String): Boolean = synchronized(stateLock) {
    if (_tokens.value?.refreshToken != refresh) return@synchronized false
    signOut(endAtServer = false)
    true
  }

  private fun signOutAndNull(): String? {
    signOut(endAtServer = false)
    return null
  }

  private fun oauthDescription(body: String): String? =
    runCatching {
      val obj = json.parseToJsonElement(body) as kotlinx.serialization.json.JsonObject
      (obj["error_description"] as? kotlinx.serialization.json.JsonPrimitive)?.content
    }.getOrNull()

  private fun oauthError(body: String): String? =
    runCatching {
      val obj = json.parseToJsonElement(body) as kotlinx.serialization.json.JsonObject
      (obj["error"] as? kotlinx.serialization.json.JsonPrimitive)?.content
    }.getOrNull()

  private fun describe(body: String): String =
    runCatching {
      val obj = json.parseToJsonElement(body) as kotlinx.serialization.json.JsonObject
      (obj["error_description"] ?: obj["error"])?.let { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
    }.getOrNull() ?: body.take(200)

  companion object {
    /** The Keycloak client in infra/keycloak/realm-gratis-gis*.json. */
    const val CLIENT_ID = "field-app"
    const val REDIRECT_URI = "gratisgis://auth-callback"
    const val SCOPES = "openid offline_access"

    /** The code on a 401 when the person's sign-in with their organization's provider has ended. */
    const val PROVIDER_SIGNIN_REQUIRED = "provider_signin_required"
    const val END_SESSION_LIMIT_MS = 5_000L
  }
}

class SignInException(message: String) : Exception(message)
