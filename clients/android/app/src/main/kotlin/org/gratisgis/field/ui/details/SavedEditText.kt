// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

/**
 * What of an edit in progress goes into the screen's saved state.
 *
 * Android keeps the whole activity's saved state to about 1 MB, and a character takes two bytes there, so an edit holding a
 * few sketches or other inline pictures can pass it on its own, which crashes the app when it goes to the background.
 * A long edit is therefore replaced there by a short marker: the view model still holds it for a rotation, and the copy
 * the database keeps on every change (tied to the account and the record) brings it back after the app is ended.
 */
object SavedEditText {
  /** About 60 KB in saved state, far from the limit even with other screens' state beside it. */
  const val MAX_CHARS = 30_000

  /** Saved in place of a long edit, so the screen knows an edit was under way and reads it from the database. */
  const val IN_DATABASE = "edit-held-in-database"

  fun of(text: String?): String? = when {
    text == null -> null
    text.length <= MAX_CHARS -> text
    else -> IN_DATABASE
  }
}
