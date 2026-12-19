// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

/**
 * The "how the outbox sends" setting, stored as one number: [IMMEDIATE] (0), [MANUAL] (-1), or
 * a count of minutes between sends. It only decides when the background drain runs. A record is
 * always queued first, and the Outbox's Sync now button sends in every mode.
 */
object SendMode {
  const val IMMEDIATE = 0
  const val MANUAL = -1

  /** The choices offered, in order. */
  val choices: List<Int> = listOf(IMMEDIATE, 5, 15, 30, 60, MANUAL)

  /** Anything not on the list falls back to immediate, so a bad stored value never stops sending silently. */
  fun clean(value: Int): Int = if (value in choices) value else IMMEDIATE

  /** Minutes to hold the background drain back for [mode]; 0 for none. */
  fun delayMinutes(mode: Int): Long = if (mode > 0) mode.toLong() else 0L
}
