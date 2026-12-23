// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

/**
 * Settings that an organization's device management pushes to the app (Android managed configuration).
 * The keys are the same on iOS (`com.apple.configuration.managed`), so one set of names works for both.
 *
 * - [KEY_PORTAL_URL] (string): the portal address people sign in to.
 * - [KEY_LOCK_PORTAL_URL] (boolean): when true, the address cannot be changed on the phone.
 * - [KEY_CLEAR_ON_REVOKE] (boolean, default false): when the portal confirms the account was disabled or deleted, clear
 *   this phone's copies of that account's data. Unsent work is held, not cleared. Only counts with a [portalUrl].
 * - [KEY_CLEAR_UNSENT_ON_REVOKE] (boolean, default false): also clear the held unsent work, after the person has
 *   had the chance to save it to a file, and at the latest after [RevocationWatch.UNSENT_DAYS] days.
 *
 * A value that is not a usable address is ignored, so a typo in the management console never leaves a
 * phone with nowhere to sign in.
 */
data class ManagedConfig(
  val portalUrl: String?,
  val lockPortalUrl: Boolean,
  val clearOnRevoke: Boolean = false,
  val clearUnsentOnRevoke: Boolean = false,
) {

  /** True when this phone must only talk to [portalUrl]. A lock without an address means nothing. */
  val locked: Boolean get() = lockPortalUrl && portalUrl != null

  /** Whether this phone is managed (an address was pushed) and the organization asked for clearing. */
  val clearsOnRevoke: Boolean get() = portalUrl != null && clearOnRevoke

  /** Whether held unsent work is cleared too. Never without [clearsOnRevoke]. */
  val clearsUnsent: Boolean get() = clearsOnRevoke && clearUnsentOnRevoke

  /** Whether [url] is the managed portal, ignoring case and a trailing slash. */
  fun isManagedPortal(url: String): Boolean =
    portalUrl != null && normalize(url) == normalize(portalUrl)

  companion object {
    const val KEY_PORTAL_URL = "portal_url"
    const val KEY_LOCK_PORTAL_URL = "lock_portal_url"
    const val KEY_CLEAR_ON_REVOKE = "clear_on_revoke"
    const val KEY_CLEAR_UNSENT_ON_REVOKE = "clear_unsent_on_revoke"
    val NONE = ManagedConfig(null, false)

    private fun normalize(url: String) = SignInAddress.normalize(url).lowercase()

    /** Read the two keys from whatever the platform hands over (a Bundle or a map). Strings "true" and "false" count as booleans. */
    fun parse(get: (String) -> Any?): ManagedConfig {
      val url = (get(KEY_PORTAL_URL) as? String)
        ?.let { SignInAddress.normalize(it) }
        // A managed address reaches a whole fleet, so it must be https: plain http (even to a private address) is ignored.
        ?.takeIf { it.startsWith("https://", ignoreCase = true) && SignInAddress.isAllowed(it) }
      fun flag(key: String) = when (val v = get(key)) {
        is Boolean -> v
        is String -> v.trim().equals("true", ignoreCase = true)
        else -> false
      }
      return ManagedConfig(url, flag(KEY_LOCK_PORTAL_URL), flag(KEY_CLEAR_ON_REVOKE), flag(KEY_CLEAR_UNSENT_ON_REVOKE))
    }
  }
}
