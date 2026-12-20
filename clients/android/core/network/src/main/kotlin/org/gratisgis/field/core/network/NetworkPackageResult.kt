// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

/** How a network package download ended. */
sealed interface NetworkPackageResult {
  /** The copy the phone already has is current (the server answered 304). */
  data object NotModified : NetworkPackageResult

  /** Every line was delivered. [etag] names this version, to send next time. */
  data class Done(val etag: String?) : NetworkPackageResult
}
