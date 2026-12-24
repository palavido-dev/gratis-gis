// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

/**
 * Answer paths of entries in a repeating group (`visits[1].photo`), for keeping what a screen holds per path in step
 * when an entry is taken out and the later ones move up.
 */
object EntryPaths {

  /**
   * Where the answer at [path] is after entry [removed] of the group at [groupPath] is taken out: the same path for an
   * answer outside that group, one lower for an answer of a later entry, and null for an answer of the removed entry.
   */
  fun afterRemoval(path: String, groupPath: String, removed: Int): String? {
    val head = "$groupPath["
    if (!path.startsWith(head)) return path
    val close = path.indexOf(']', head.length)
    if (close < 0) return path
    val index = path.substring(head.length, close).toIntOrNull() ?: return path
    return when {
      index == removed -> null
      index > removed -> head + (index - 1) + path.substring(close)
      else -> path
    }
  }
}
