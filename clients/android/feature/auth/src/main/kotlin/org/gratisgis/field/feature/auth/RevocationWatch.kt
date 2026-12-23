// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

/**
 * What counts as the portal saying "this account was removed", and the rule for acting on it. Only two things count:
 * an API answer carrying the code `account_disabled` or `account_deleted`, and the sign-in server refusing a refresh
 * because the user is disabled. Nothing else is a signal: an expired or idled-out session, a signed-out-everywhere
 * session, no network, a timeout, a 5xx, a 429, a 401 without the code, or a changed address. Those never lead to
 * clearing anything.
 */
object RevocationSignal {
  private val CODES = setOf("account_disabled", "account_deleted")

  fun fromApi(status: Int, code: String?): Boolean = (status == 401 || status == 403) && code in CODES

  /** The token endpoint's refusal. The description must say the user is disabled; "session not active" and the like are not. */
  fun fromRefresh(status: Int, error: String?, description: String?): Boolean =
    (status == 400 || status == 401) && error == "invalid_grant" &&
      description?.contains("disabled", ignoreCase = true) == true
}

/** Where the first sighting is kept, so it survives the app being closed. */
interface RevocationStore {
  var firstSeenAt: Long?
}

/**
 * A signal must be seen twice, at least [MIN_GAP_MS] apart, before the phone acts. The first sighting only records the
 * time. Anything that shows the account is fine again ([clear]) forgets it.
 */
class RevocationWatch(private val store: RevocationStore, private val clock: () -> Long = System::currentTimeMillis) {
  enum class Outcome { FIRST, WAITING, CONFIRMED }

  val pending: Boolean get() = store.firstSeenAt != null

  /** True when a sighting is recorded and the gap has passed, so a new look is due. */
  fun secondLookDue(): Boolean = store.firstSeenAt?.let { clock() - it >= MIN_GAP_MS } ?: false

  fun signal(): Outcome {
    val first = store.firstSeenAt
    if (first == null) {
      store.firstSeenAt = clock()
      return Outcome.FIRST
    }
    return if (clock() - first >= MIN_GAP_MS) Outcome.CONFIRMED else Outcome.WAITING
  }

  fun clear() {
    if (store.firstSeenAt != null) store.firstSeenAt = null
  }

  companion object {
    const val MIN_GAP_MS = 10 * 60 * 1000L

    /** Days the held unsent work is kept when the organization asked to clear it too, unless the person finishes first. */
    const val UNSENT_DAYS = 14
  }
}
