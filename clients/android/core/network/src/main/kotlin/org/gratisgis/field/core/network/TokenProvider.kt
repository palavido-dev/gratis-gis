// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

/**
 * What the HTTP client needs from whoever owns the session. Kept as
 * an interface so :core:network does not depend on :feature:auth and
 * tests can supply a fixed token.
 */
interface TokenProvider {
  /** The current access token, or null when signed out. */
  suspend fun accessToken(): String?

  /** Obtain a fresh access token after a 401. Null means the session
   *  is gone and the caller should treat the user as signed out. */
  suspend fun refreshAccessToken(): String?

  /**
   * [refreshAccessToken] for a caller that knows which token was refused. Many requests can be
   * refused with the same expired token at once; a provider that is told which one can give all of
   * them the one token it refreshed to, instead of refreshing again for each. The default ignores
   * [rejected].
   */
  suspend fun refreshAccessToken(rejected: String?): String? = refreshAccessToken()

  /**
   * Told about every answer from the portal's API (status and the body's `code`, if any), so the session can notice
   * the portal saying the account was removed. [token] is the access token the request carried, so an answer to an old
   * request is not taken for the current session. It must be cheap and must not throw. The default ignores it.
   */
  fun noteResponse(status: Int, code: String?, token: String? = null) {}
}

object NoTokens : TokenProvider {
  override suspend fun accessToken(): String? = null
  override suspend fun refreshAccessToken(): String? = null
}
