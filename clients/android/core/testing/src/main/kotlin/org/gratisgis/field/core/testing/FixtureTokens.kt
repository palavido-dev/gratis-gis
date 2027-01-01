// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.testing

import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.feature.auth.TokenSet
import java.util.Base64

/** Fake sign-in material. The signature is not checked by the app (the server does that). */
object FixtureTokens {
  const val SUBJECT = "fixture-user-1"
  const val USERNAME = "fixture.user"

  /** An unsigned JWT the app can read claims from, with `iss` set so refresh finds discovery. */
  fun accessToken(issuer: String, expiresAtSeconds: Long = FAR_FUTURE_SECONDS, subject: String = SUBJECT): String {
    val enc = Base64.getUrlEncoder().withoutPadding()
    fun part(json: String) = enc.encodeToString(json.toByteArray(Charsets.UTF_8))
    val header = part("""{"alg":"none","typ":"JWT"}""")
    val payload = part(
      buildJsonObject {
        put("iss", issuer)
        put("sub", subject)
        put("preferred_username", USERNAME)
        put("org_role", "editor")
        put("exp", expiresAtSeconds)
      }.toString(),
    )
    return "$header.$payload.fixture"
  }

  /** A signed-in session that will not expire during a test run. */
  fun tokenSet(issuer: String): TokenSet = TokenSet(
    accessToken = accessToken(issuer),
    refreshToken = "fixture-refresh-token",
    idToken = null,
    expiresAtMs = FAR_FUTURE_SECONDS * 1000,
    scope = "openid offline_access",
  )

  /** 2100-01-01. */
  private const val FAR_FUTURE_SECONDS = 4_102_444_800L
}
