// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class EditStashTest {
  private val dir = Files.createTempDirectory("stash").toFile()
  private val stash = EditStash(dir)

  @Test
  fun aShortTextStaysInSavedStateAsItIs() {
    assertEquals("{\"a\":1}", stash.hold("k1", "{\"a\":1}"))
    assertEquals("{\"a\":1}", stash.read("{\"a\":1}"))
    assertTrue(dir.listFiles().orEmpty().isEmpty())
  }

  @Test
  fun aLongTextGoesToAFileAndComesBackWholeWithOnlyTheNameInSavedState() {
    val text = "x".repeat(900_000) + "é\u2603"
    val held = stash.hold("k1", text)!!
    assertTrue(held.startsWith(EditStash.FILE_PREFIX))
    assertTrue("saved state holds only a name", held.length < 100)
    assertEquals(text, stash.read(held))
  }

  @Test
  fun aNewShortTextOrNullRemovesTheFile() {
    stash.hold("k1", "y".repeat(100_000))
    assertEquals(1, dir.listFiles()!!.size)
    assertEquals("short", stash.hold("k1", "short"))
    assertTrue(dir.listFiles().orEmpty().isEmpty())
    stash.hold("k1", "y".repeat(100_000))
    assertNull(stash.hold("k1", null))
    assertTrue(dir.listFiles().orEmpty().isEmpty())
  }

  @Test
  fun aLongTextIsReplacedNotAppendedAndAGoneFileReadsAsNothing() {
    val first = stash.hold("k1", "a".repeat(50_000))!!
    val second = stash.hold("k1", "b".repeat(60_000))!!
    assertEquals(first, second)
    assertEquals("b".repeat(60_000), stash.read(second))
    dir.listFiles()!!.forEach { it.delete() }
    assertNull(stash.read(second))
  }

  @Test
  fun aNameThatLeavesTheFolderIsNeverRead() {
    assertNull(stash.read(EditStash.FILE_PREFIX + "../secret"))
    assertFalse(stash.read("plain") == null)
  }
}
