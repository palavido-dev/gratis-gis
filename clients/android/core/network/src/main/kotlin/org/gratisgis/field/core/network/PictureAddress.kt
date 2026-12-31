// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import java.util.Base64

/** Where a picture in a form comes from, and how it may be fetched. */
sealed interface PictureSource {
  /** A `data:` address: the bytes are in the address itself. */
  class Inline(val bytes: ByteArray) : PictureSource

  /** The portal's own API address: fetched with the signed-in client. */
  class Portal(val url: String) : PictureSource

  /** Any other https address: fetched with a client that carries no token, cookie or other credential. */
  class Plain(val url: String) : PictureSource

  /** Not fetched: http, a path without a leading slash, another scheme, or nothing. The form shows its placeholder. */
  data object Refused : PictureSource
}

/**
 * Sorts the address an author typed for a picture, as the web would read it (the web page sets it as an image source):
 * a `data:` image is the picture itself, `//host/x` and `/path` resolve against the portal, `https:` is fetched.
 * `http:` is refused (the apps talk https only) and so is anything the web could not resolve without knowing the
 * page's own path. Only an address under the portal's API gets the signed-in client; no other host sees the token.
 */
object PictureAddress {
  fun classify(address: String?, apiBaseUrl: String, maxBytes: Long): PictureSource {
    val a = address?.trim().orEmpty()
    if (a.isEmpty()) return PictureSource.Refused
    if (a.startsWith("data:", ignoreCase = true)) return inline(a, maxBytes)
    val absolute = when {
      a.startsWith("https://", ignoreCase = true) -> a
      a.startsWith("//") -> "https:$a"
      a.startsWith("/") -> origin(apiBaseUrl)?.let { it + a } ?: return PictureSource.Refused
      else -> return PictureSource.Refused
    }
    // The signed-in client's own check decides what is the portal's: same scheme, host and port, under the API.
    return if (PortalClient.portalUrl(apiBaseUrl, absolute) != null) PictureSource.Portal(absolute) else PictureSource.Plain(absolute)
  }

  /** `scheme://host:port` of the portal's API, or null when it does not parse. */
  private fun origin(apiBaseUrl: String): String? {
    val base = runCatching { io.ktor.http.Url(apiBaseUrl.trimEnd('/')) }.getOrNull() ?: return null
    val port = if (base.port == base.protocol.defaultPort) "" else ":${base.port}"
    return "${base.protocol.name}://${base.host}$port"
  }

  private fun inline(address: String, maxBytes: Long): PictureSource {
    val comma = address.indexOf(',')
    if (comma < 0) return PictureSource.Refused
    val head = address.substring(5, comma).lowercase()
    val parts = head.split(';')
    // Only a base64 picture of a kind the phones can draw. SVG is text and is not drawn.
    if (!parts.first().startsWith("image/") || parts.first() == "image/svg+xml" || "base64" !in parts) return PictureSource.Refused
    val payload = address.substring(comma + 1)
    // Base64 is 4 characters for 3 bytes, so the size is known before anything is decoded.
    if (payload.length.toLong() * 3 / 4 > maxBytes) return PictureSource.Refused
    val bytes = runCatching { Base64.getMimeDecoder().decode(payload.replace("%2B", "+").replace("%2F", "/").replace("%3D", "=")) }.getOrNull()
      ?: return PictureSource.Refused
    return if (bytes.isEmpty() || bytes.size > maxBytes) PictureSource.Refused else PictureSource.Inline(bytes)
  }
}
