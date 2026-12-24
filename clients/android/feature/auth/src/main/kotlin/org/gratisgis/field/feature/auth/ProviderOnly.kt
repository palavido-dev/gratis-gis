// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

/**
 * An organization can require its identity provider (Entra, Okta and the like). The portal then refuses a token that
 * came from a password sign-in, with this 401 text (`PROVIDER_ONLY_MESSAGE` in the portal API). The phone shows its
 * own plain words for it instead of "your sign-in has expired", which would send the person round in a circle.
 */
object ProviderOnly {
  /** The start of the portal's refusal. The rest of the sentence may be reworded by the portal, so only this is matched. */
  const val REFUSAL_PREFIX = "This organization requires signing in through its identity provider"

  fun isRefusal(status: Int, message: String?): Boolean =
    status == 401 && message?.startsWith(REFUSAL_PREFIX) == true
}
