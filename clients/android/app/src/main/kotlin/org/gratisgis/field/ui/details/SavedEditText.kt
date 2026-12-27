// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

/**
 * What of an edit in progress goes into the screen's saved state.
 *
 * Android keeps the whole activity's saved state to about 1 MB, and a character takes two bytes there, so an edit holding a
 * few sketches or other inline pictures can pass it on its own, which crashes the app when it goes to the background.
 * A long edit is therefore left out of saved state altogether: the view model still holds it for a rotation, and the copy
 * the database keeps on every change (tied to the account and the record) brings it back after the app is ended.
 */
object SavedEditText {
  /** About 60 KB in saved state, far from the limit even with other screens' state beside it. */
  const val MAX_CHARS = 30_000

  fun of(text: String?): String? = text?.takeIf { it.length <= MAX_CHARS }
}
