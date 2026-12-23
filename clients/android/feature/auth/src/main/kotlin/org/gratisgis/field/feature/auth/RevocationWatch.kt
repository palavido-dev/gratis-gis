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

  /**
   * The token endpoint's refusal. Keycloak says exactly `User disabled` for a real disable (checked against 26.8.2).
   * Everything else it can say, such as an idle or revoked session, "Stale token" or a missing offline session, is not
   * a signal. If an upgrade changes the text this fails safe: nothing is cleared, and a CI check on the real Keycloak
   * catches the change. A deleted person never shows up here ("Offline user session not found"); deletion is only seen
   * through an API answer carrying `account_deleted`.
   */
  fun fromRefresh(status: Int, error: String?, description: String?): Boolean =
    (status == 400 || status == 401) && error == "invalid_grant" &&
      description?.trim().equals(USER_DISABLED, ignoreCase = true)

  /** The sign-in server's text for a disabled user. */
  const val USER_DISABLED = "User disabled"
}

/** The first time the portal said an account was removed, and whose account it was. */
data class Sighting(val atMs: Long, val account: String)

/** Where the first sighting is kept, so it survives the app being closed. */
interface RevocationStore {
  var sighting: Sighting?
}

/**
 * A signal must be seen twice for the same account, at least [MIN_GAP_MS] apart, before the phone acts. The first
 * sighting only records the time and the account. A sighting for another account starts over, and anything that shows
 * the account is fine again, or ends the session ([clear]), forgets it, so a stale sighting can never let a later single
 * signal confirm at once.
 */
class RevocationWatch(private val store: RevocationStore, private val clock: () -> Long = System::currentTimeMillis) {
  enum class Outcome { FIRST, WAITING, CONFIRMED }

  fun signal(account: String): Outcome {
    val seen = store.sighting
    val now = clock()
    // A different account, or a clock that went back, starts a fresh first sighting.
    if (seen == null || seen.account != account || now < seen.atMs) {
      store.sighting = Sighting(now, account)
      return Outcome.FIRST
    }
    return if (now - seen.atMs >= MIN_GAP_MS) Outcome.CONFIRMED else Outcome.WAITING
  }

  fun clear() {
    if (store.sighting != null) store.sighting = null
  }

  companion object {
    const val MIN_GAP_MS = 10 * 60 * 1000L

    /** Days the held unsent work is kept when the organization asked to clear it too, unless the person finishes first. */
    const val UNSENT_DAYS = 14
  }
}
