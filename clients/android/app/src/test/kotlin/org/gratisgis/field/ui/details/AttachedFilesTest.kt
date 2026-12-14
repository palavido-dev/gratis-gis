// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class AttachedFilesTest {
  @Test
  fun aFileKeepsItsNameAndExtensionWhenWritten() {
    val root = Files.createTempDirectory("opened").toFile()
    val one = AttachedFiles.write(root, "Salsa Tatemada (Clone).pdf", byteArrayOf(1, 2, 3))
    val two = AttachedFiles.write(root, "Salsa Tatemada (Clone).pdf", byteArrayOf(4))
    assertEquals("Salsa Tatemada (Clone).pdf", one.name)
    assertEquals(listOf<Byte>(1, 2, 3), one.readBytes().toList())
    // Two files with one name never meet.
    assertNotEquals(one.parentFile, two.parentFile)
    assertTrue(two.isFile)
  }

  @Test
  fun aNameCannotLeaveItsFolder() {
    assertEquals("voice_note.m4a", AttachedFiles.safeName("voice/note.m4a"))
    assertEquals("file", AttachedFiles.safeName(".."))
    assertEquals("file", AttachedFiles.safeName("  "))
  }

  @Test
  fun onlyDocumentsPicturesAndSoundAreHandedToAViewer() {
    assertEquals("application/pdf", AttachedFiles.mimeOf("Report.PDF"))
    assertEquals("audio/mp4", AttachedFiles.mimeOf("voice.m4a"))
    assertEquals("image/png", AttachedFiles.mimeOf("sig.png"))
    assertNull(AttachedFiles.mimeOf("update.apk"))
    assertNull(AttachedFiles.mimeOf("page.html"))
    assertNull(AttachedFiles.mimeOf("noextension"))
  }
}
