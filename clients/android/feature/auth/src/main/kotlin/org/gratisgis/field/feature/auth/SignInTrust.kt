// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import java.net.URI

/**
 * Decides when the person must confirm the sign-in server before the browser opens.
 *
 * A portal names its own sign-in server in its discovery answer. The app signs in at whatever that
 * names, so a portal address from a link or QR code must not be trusted blindly. The rule: no
 * question when the sign-in server is on the portal's own host, or when this phone already signed in
 * to this portal through the same server. Anything else is shown to the person, with both hosts.
 */
object SignInTrust {
  private fun clean(url: String) = url.trim().trimEnd('/').lowercase()

  /** The host of [url], or the text itself when it does not parse. */
  fun host(url: String): String = runCatching { URI(url.trim()).host }.getOrNull()?.lowercase() ?: url.trim()

  /** Whether the person has to confirm before signing in at [issuer] for [portalUrl]. */
  fun needsConfirm(portalUrl: String, issuer: String, trustedIssuer: String?): Boolean {
    if (host(portalUrl) == host(issuer)) return false
    return trustedIssuer == null || clean(trustedIssuer) != clean(issuer)
  }
}

/** What a person types in the portal box. */
object SignInAddress {
  /** "portal.example.org" means https. An address that already says http:// or https:// is kept as typed. */
  fun normalize(text: String): String {
    val t = text.trim().trimEnd('/')
    if (t.isEmpty()) return t
    return if (t.contains("://")) t else "https://$t"
  }
}
