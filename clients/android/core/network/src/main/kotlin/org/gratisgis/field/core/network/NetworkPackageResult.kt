// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

/** How a network package download ended. */
sealed interface NetworkPackageResult {
  /** The copy the phone already has is current (the server answered 304). */
  data object NotModified : NetworkPackageResult

  /** The network has more features than the phone's cap; the lines delivered are partial and must be discarded. */
  data class TooLarge(val limit: Int) : NetworkPackageResult

  /** The stream stopped before its end line (a dropped connection): discard what arrived, keep no ETag. */
  data object Incomplete : NetworkPackageResult

  /** Every line was delivered and the last was the end line. [etag] names this version, to send next time. */
  data class Done(val etag: String?) : NetworkPackageResult
}
