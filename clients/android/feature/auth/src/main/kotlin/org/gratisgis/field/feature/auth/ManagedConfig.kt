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
 * - [KEY_VOICE] (string: `off`, `on_device`, `on`) and [KEY_TRACK_LOGS] (string `on` or `off`, or a boolean): limits
 *   for voice capture and track logs. They can only make the portal's own setting stricter, never looser.
 * - [KEY_ALLOW_GALLERY_COPY] (boolean, default true): when false, photos are never copied to the phone's gallery and
 *   the "also save photos to the gallery" switch is not shown. A copy already in the gallery is left alone.
 *
 * A value that is not a usable address is ignored, so a typo in the management console never leaves a
 * phone with nowhere to sign in.
 */
data class ManagedConfig(
  val portalUrl: String?,
  val lockPortalUrl: Boolean,
  val clearOnRevoke: Boolean = false,
  val clearUnsentOnRevoke: Boolean = false,
  /** [KEY_VOICE]: `off`, `on_device` or `on`. Null when not set. */
  val voice: String? = null,
  /** [KEY_TRACK_LOGS]: `off` or `on`. Null when not set. */
  val trackLogs: String? = null,
  /** [KEY_ALLOW_GALLERY_COPY]: false turns gallery copies off. True when not set. */
  val allowGalleryCopy: Boolean = true,
) {

  /** What the organization's device management limits on this phone. It can only make the portal's setting stricter. */
  val fieldLimits: org.gratisgis.field.core.network.FieldPolicy
    get() = org.gratisgis.field.core.network.FieldPolicy.fromManaged(voice, trackLogs)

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
    const val KEY_VOICE = "voice"
    const val KEY_TRACK_LOGS = "track_logs"
    const val KEY_ALLOW_GALLERY_COPY = "allow_gallery_copy"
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
      // Voice and track logs are limits, so a word that is not understood is kept and read as the strictest choice.
      val voice = (get(KEY_VOICE) as? String)?.trim()?.takeIf { it.isNotEmpty() }
      val tracks = when (val v = get(KEY_TRACK_LOGS)) {
        is Boolean -> if (v) "on" else "off"
        is String -> v.trim().takeIf { it.isNotEmpty() }
        else -> null
      }
      return ManagedConfig(url, flag(KEY_LOCK_PORTAL_URL), flag(KEY_CLEAR_ON_REVOKE), flag(KEY_CLEAR_UNSENT_ON_REVOKE), voice, tracks,
        // Only an explicit false turns it off, so a typo in the console never takes a feature away.
        allowGalleryCopy = when (val v = get(KEY_ALLOW_GALLERY_COPY)) {
          is Boolean -> v
          is String -> !v.trim().equals("false", ignoreCase = true)
          else -> true
        })
    }
  }
}
