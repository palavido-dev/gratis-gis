// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.collection

import org.gratisgis.field.R
import org.gratisgis.field.core.network.PortalError

/** Why fetching a collection's forms failed, in the words the person is told. The iPhone says the same four things. */
enum class FormFetchProblem(val message: Int) {
  /** No signal, or the portal did not answer. */
  NoConnection(R.string.collection_open_online_needs_connection),

  /** The sign-in has expired. */
  SignIn(R.string.error_session_expired),

  /** The account may not read this collection's forms. */
  NoAccess(R.string.collection_fetch_no_access),

  /** Anything else. */
  Other(R.string.collection_fetch_failed),
  ;

  companion object {
    fun of(t: Throwable): FormFetchProblem = when {
      t is PortalError.Auth && t.status == 401 -> SignIn
      t is PortalError.Auth && t.status == 403 -> NoAccess
      // The collection was deleted or unshared since the list loaded: from here it reads the same as no access.
      t is PortalError.NotFound -> NoAccess
      t is java.io.IOException || t is io.ktor.client.plugins.HttpRequestTimeoutException -> NoConnection
      else -> Other
    }
  }
}
