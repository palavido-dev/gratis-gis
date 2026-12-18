// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import java.net.URI
import java.net.URLDecoder

/**
 * A collection a link or QR code points at: which portal, and which collection on it.
 *
 * Two spellings are read, both made by the portal's "Open in the field app" panel:
 *  - `gratisgis://open?portal=https%3A%2F%2Fhost&collection=<id>`, the button on the landing page;
 *  - `https://host/open-in-app/<id>`, the link and QR code itself (what the in-app scanner reads).
 *
 * Only https portals are accepted, like the sign-in screen, and the id must look like a collection id, so a
 * crafted link can neither point the app at a plain-http address nor smuggle anything else into a request path.
 */
data class CollectionLink(val portal: String, val collectionId: String) {

  companion object {
    private val uuid = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

    fun parse(raw: String?): CollectionLink? {
      val text = raw?.trim().orEmpty()
      if (text.isEmpty() || text.length > 2000) return null
      val uri = try { URI(text) } catch (_: Exception) { return null }
      return when (uri.scheme?.lowercase()) {
        "gratisgis" -> fromAppLink(uri)
        "https" -> fromWebLink(uri)
        else -> null
      }
    }

    private fun fromAppLink(uri: URI): CollectionLink? {
      if (!uri.host.equals("open", ignoreCase = true)) return null
      val query = (uri.rawQuery ?: return null).split('&').mapNotNull { part ->
        val i = part.indexOf('=')
        if (i <= 0) null else part.substring(0, i) to URLDecoder.decode(part.substring(i + 1), "UTF-8")
      }.toMap()
      val portal = normalizePortal(query["portal"]) ?: return null
      val id = query["collection"]?.takeIf { uuid.matches(it) } ?: return null
      return CollectionLink(portal, id.lowercase())
    }

    private fun fromWebLink(uri: URI): CollectionLink? {
      val path = uri.rawPath ?: return null
      val match = Regex("^/open-in-app/([^/]+)/?$").find(path) ?: return null
      val id = match.groupValues[1].takeIf { uuid.matches(it) } ?: return null
      val portal = normalizePortal("https://${uri.rawAuthority ?: return null}") ?: return null
      return CollectionLink(portal, id.lowercase())
    }

    /** `https://host[:port]` with no path, or null when it is not an https address. */
    fun normalizePortal(raw: String?): String? {
      val text = raw?.trim().orEmpty()
      val uri = try { URI(text) } catch (_: Exception) { return null }
      if (!uri.scheme.equals("https", ignoreCase = true)) return null
      val host = uri.host?.lowercase() ?: return null
      if (uri.rawUserInfo != null) return null
      return if (uri.port == -1) "https://$host" else "https://$host:${uri.port}"
    }

    /** True when two portal addresses are the same portal, ignoring case, a trailing slash and any path. */
    fun samePortal(a: String, b: String): Boolean {
      val x = normalizePortal(a) ?: return false
      val y = normalizePortal(b) ?: return false
      return x == y
    }
  }
}
