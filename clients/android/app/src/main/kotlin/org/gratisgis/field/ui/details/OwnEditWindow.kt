// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import java.time.Instant
import java.time.OffsetDateTime
import java.time.ZoneOffset
import java.time.ZonedDateTime

/** What the own-edit window says about one feature, for the details sheet. */
sealed interface EditWindow {
  /** No window applies to this person, or nothing is known: editing is offered as usual. */
  data object Unlimited : EditWindow

  /** The window has closed (or never opens: someone else's record). The server would refuse. */
  data object Closed : EditWindow

  /** [millis] are left, by this device's clock. The server's clock decides when it is sent. */
  data class Open(val millis: Long) : EditWindow
}

/**
 * The own-edit window of a data collection (#1041), read the way the
 * server states it. The server enforces it, from its own clock; this
 * only decides what the sheet offers and says, so a person is not led
 * into an edit that will be refused when it syncs.
 *
 * - A read that carried `x-data-collection-id` marks each feature with
 *   `_edit_window_remaining_ms` for a caller limited to their own rows.
 *   `0` means closed (or not theirs) and stays true. A positive value
 *   only says the caller is limited; it is stale by now, so the time
 *   left is worked out from `_created_at`.
 * - The delta feed has no such key but carries `_created_at`. There the
 *   window applies only when the layer itself limits to own rows.
 */
object OwnEditWindow {
  /** No window set: a collector may change their own records at any time. */
  const val UNLIMITED = "unlimited"
  private const val REMAINING_KEY = "_edit_window_remaining_ms"

  /** The collection's stored duration: absent is unlimited, null is "never", unreadable is unlimited. */
  fun windowOf(collectionData: JsonObject?): String? {
    val raw = collectionData?.get("ownEditWindow") ?: return UNLIMITED
    if (raw is JsonNull) return null
    val text = (raw as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return UNLIMITED
    return if (end(Instant.EPOCH, text) != null) text else UNLIMITED
  }

  fun of(
    properties: JsonObject,
    window: String?,
    layerLimitsToOwnRows: Boolean,
    now: Instant,
    userId: String? = null,
  ): EditWindow {
    val marked = (properties[REMAINING_KEY] as? JsonPrimitive)?.doubleOrNull
    if (marked == 0.0) return EditWindow.Closed
    val limited = marked != null || layerLimitsToOwnRows
    if (!limited) return EditWindow.Unlimited
    // As the server does for a limited caller: a record somebody else created has no time left.
    if (marked == null) {
      val creator = (properties["_created_by"] as? JsonPrimitive)?.contentOrNull
      if (userId != null && creator != null && creator != userId) return EditWindow.Closed
    }
    if (window == null) return EditWindow.Closed
    if (window == UNLIMITED) return EditWindow.Unlimited
    val created = (properties["_created_at"] as? JsonPrimitive)?.contentOrNull?.let(::parse)
      // The server fails closed on a record with no creation time. A marked one has already
      // been judged open by the server, so only an unmarked one is closed here.
      ?: return if (marked == null) EditWindow.Closed else EditWindow.Unlimited
    val end = end(created, window) ?: return EditWindow.Unlimited
    val left = end.toEpochMilli() - now.toEpochMilli()
    return if (left <= 0) EditWindow.Closed else EditWindow.Open(left)
  }

  private fun parse(text: String): Instant? =
    runCatching { OffsetDateTime.parse(text).toInstant() }.getOrNull()
      ?: runCatching { Instant.parse(text) }.getOrNull()

  private val duration =
    Regex("^P(?=\\d|T\\d)(?:(\\d+)Y)?(?:(\\d+)M)?(?:(\\d+)W)?(?:(\\d+)D)?(?:T(?=\\d)(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+)S)?)?$")

  /** The instant an ISO 8601 duration ends from [start] (UTC calendar maths, as the server does), or null if it is not one. */
  fun end(start: Instant, text: String): Instant? {
    val m = duration.matchEntire(text) ?: return null
    fun n(i: Int): Long = m.groupValues[i].toLongOrNull() ?: 0L
    return runCatching {
      ZonedDateTime.ofInstant(start, ZoneOffset.UTC)
        .plusYears(n(1)).plusMonths(n(2)).plusWeeks(n(3)).plusDays(n(4))
        .plusHours(n(5)).plusMinutes(n(6)).plusSeconds(n(7))
        .toInstant()
    }.getOrNull()
  }
}
