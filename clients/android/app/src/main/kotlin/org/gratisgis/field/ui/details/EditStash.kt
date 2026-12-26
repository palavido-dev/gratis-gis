// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import java.io.File
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/**
 * Where an edit in progress is kept so Android ending the app does not lose it.
 *
 * Android keeps the whole activity's saved state to about 1 MB, and a text holding a few sketches or other inline pictures
 * can pass that on its own (a character takes two bytes there), which crashes the app when it goes to the background. So a
 * short text stays in saved state as it is, and a long one is written to a private file and saved state holds only the
 * name of that file. Nothing is cut: what comes back is exactly what was kept.
 */
class EditStash(private val dir: File) {
  /**
   * What to put in saved state for [text] of the edit named [key]: the text itself when short, else the name of the file
   * it was written to, or null for no text. When the file cannot be written the text stays in saved state only if it is
   * short enough to be safe; a long one that could not be kept returns null rather than risk the crash.
   */
  fun hold(key: String, text: String?): String? {
    val file = fileFor(key)
    if (text == null) {
      runCatching { Files.deleteIfExists(file.toPath()) }
      return null
    }
    if (text.length <= INLINE_MAX) {
      runCatching { Files.deleteIfExists(file.toPath()) }
      return text
    }
    return try {
      dir.mkdirs()
      val tmp = File(dir, file.name + ".tmp")
      tmp.writeText(text, Charsets.UTF_8)
      try {
        Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
      } catch (_: AtomicMoveNotSupportedException) {
        Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
      }
      FILE_PREFIX + file.name
    } catch (_: Exception) {
      null
    }
  }

  /** The text that [held] stands for: itself, or the file's content; null when the file is gone. */
  fun read(held: String?): String? {
    if (held == null || !held.startsWith(FILE_PREFIX)) return held
    val name = held.removePrefix(FILE_PREFIX)
    if (name.contains('/') || name.contains('\\') || name.contains("..")) return null
    return runCatching { File(dir, name).takeIf { it.isFile }?.readText(Charsets.UTF_8) }.getOrNull()
  }

  private fun fileFor(key: String): File = File(dir, "edit-" + key.filter { it.isLetterOrDigit() || it == '-' }.take(64) + ".json")

  companion object {
    /** A text up to this many characters (about 60 KB in saved state) is kept there as it is. */
    const val INLINE_MAX = 30_000
    const val FILE_PREFIX = "stash:"
  }
}
