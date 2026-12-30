// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

object PersonChange {
  /** Whether a sign-in finished as another person than the one whose screens were open ([before] null: nothing was open). */
  fun differs(before: String?, now: String?): Boolean = before != null && before != now
}
