// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import org.gratisgis.field.core.network.PortalError
import org.gratisgis.field.feature.auth.SignInException

/**
 * Why finding the portal at a typed address failed, in the few ways a field worker can act on. The sign-in
 * screen shows a plain sentence for each; the library's own wording (an unresolved host, a cleartext policy)
 * is for the log, not for the person.
 */
internal enum class SignInProblem {
  /** The text is not an address at all. */
  BAD_ADDRESS,

  /** An address that would go over plain http. */
  HTTPS_ONLY,

  /** No such host: usually a typing mistake. */
  UNKNOWN_HOST,

  /** The host did not answer: no signal, or the wrong address. */
  UNREACHABLE,

  /** The secure connection could not be verified. */
  TLS,

  /** Something answered, but not as a GratisGIS portal. */
  NOT_A_PORTAL,
}

internal object SignInProblems {
  /**
   * The problem [t] stands for, or null when its own message is already a sentence to show: the portal's
   * own refusals ([PortalError], [SignInException]) and the sign-in checks' own English sentences.
   */
  fun of(t: Throwable): SignInProblem? = when {
    t is java.net.UnknownHostException -> SignInProblem.UNKNOWN_HOST
    t is javax.net.ssl.SSLException -> SignInProblem.TLS
    t is java.net.ConnectException || t is java.net.SocketTimeoutException ||
      t is io.ktor.client.plugins.HttpRequestTimeoutException -> SignInProblem.UNREACHABLE
    t is java.io.IOException && t.message?.contains("CLEARTEXT", ignoreCase = true) == true -> SignInProblem.HTTPS_ONLY
    t is java.io.IOException -> null
    t is PortalError || t is SignInException -> null
    t is java.util.concurrent.CancellationException -> null
    // An answer the app cannot read (a web page, not the portal's JSON).
    else -> SignInProblem.NOT_A_PORTAL
  }
}
