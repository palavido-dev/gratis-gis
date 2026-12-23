// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import java.net.URI

/**
 * Decides when the person must confirm the sign-in server before the browser opens.
 *
 * A portal names its own sign-in server and its own API address in its discovery answer. The app signs in at
 * whatever the first names and sends the token to the second, so a portal address from a link or QR code must not be
 * trusted blindly. The rule: no question when the sign-in server and the API are both on the portal's own host, or
 * when this phone already signed in to this portal through the same pair. Anything else is shown to the person.
 */
object SignInTrust {
  private fun clean(url: String) = url.trim().trimEnd('/').lowercase()

  /**
   * The host of [url] in its ASCII (punycode) form, so a look-alike made of other letters cannot read like the real
   * one. Text that does not parse is returned as typed: that only ever makes the question appear (the parser is
   * deliberately strict, do not loosen it).
   */
  fun host(url: String): String {
    // URI refuses letters outside ASCII in a host, and URL takes them, so URL is the fallback for those.
    val h = (runCatching { URI(url.trim()).host }.getOrNull() ?: runCatching { java.net.URL(url.trim()).host }.getOrNull())
      ?.lowercase()?.takeIf { it.isNotEmpty() } ?: return url.trim()
    return runCatching { java.net.IDN.toASCII(h) }.getOrDefault(h)
  }

  /** What a trusted portal is remembered by: its sign-in server and its API address. */
  fun fingerprint(issuer: String, apiBaseUrl: String): String = clean(issuer) + " " + clean(apiBaseUrl)

  /** Whether the person has to confirm before signing in at [issuer], with the API at [apiBaseUrl], for [portalUrl]. */
  fun needsConfirm(portalUrl: String, issuer: String, apiBaseUrl: String, trusted: String?): Boolean {
    val portal = host(portalUrl)
    if (portal == host(issuer) && portal == host(apiBaseUrl)) return false
    return trusted == null || trusted != fingerprint(issuer, apiBaseUrl)
  }

  private fun port(u: URI): Int = if (u.port != -1) u.port else if (u.scheme.equals("https", true)) 443 else if (u.scheme.equals("http", true)) 80 else -1

  /** Whether [endpoint] has the scheme, host and port of [issuer]. */
  fun sameOrigin(issuer: String, endpoint: String): Boolean {
    val a = runCatching { URI(issuer.trim()) }.getOrNull() ?: return false
    val b = runCatching { URI(endpoint.trim()) }.getOrNull() ?: return false
    if (a.host == null || b.host == null) return false
    return a.scheme.equals(b.scheme, true) && a.host.equals(b.host, true) && port(a) == port(b)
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

  /**
   * Whether [url] (as [normalize] made it) names a host at all. Text with a space in it, or nothing after the
   * scheme, is not an address; it is told apart from a real address that simply is not reachable.
   */
  fun looksLikeAddress(url: String): Boolean {
    val t = url.trim()
    if (t.any { it.isWhitespace() }) return false
    val u = runCatching { URI(t) }.getOrNull() ?: return false
    if (u.scheme == null) return false
    return !u.host.isNullOrEmpty()
  }

  /**
   * The apps sign in over https. Plain http is for a test server on this machine or the local network only,
   * where there is nothing to intercept it on the way.
   */
  fun isAllowed(url: String): Boolean {
    val u = runCatching { URI(url) }.getOrNull() ?: return false
    val host = u.host?.lowercase() ?: return false
    if (u.scheme.equals("https", true)) return true
    if (!u.scheme.equals("http", true)) return false
    if (host == "localhost" || host.endsWith(".local")) return true
    val p = host.split('.').mapNotNull { it.toIntOrNull() }
    if (p.size != 4 || host.any { it.isLetter() }) return false
    return p[0] == 127 || p[0] == 10 || (p[0] == 192 && p[1] == 168) || (p[0] == 172 && p[1] in 16..31)
  }
}
