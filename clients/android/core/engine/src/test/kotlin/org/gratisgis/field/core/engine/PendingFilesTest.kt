// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.engine

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PendingFilesTest {
  private fun obj(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

  private val answer = obj("""{"visits":[{"note":"a","photo":[{"name":"s.jpg","key":"k"},{"pendingFile":"f1"}]},{"photo":[{"pendingFile":"f2"}]}],"x":1}""")

  @Test fun everyPlaceholderIsFoundWhereverItSits() {
    assertEquals(setOf("f1", "f2"), PendingFiles.all(answer))
    assertTrue(PendingFiles.hasAny(answer))
    assertFalse(PendingFiles.hasAny(obj("""{"a":[{"name":"s.jpg"}]}""")))
  }

  @Test fun openingTurnsPlaceholdersBackIntoPlainIds() {
    val ids = PendingFiles.toIds(answer)
    assertEquals(obj("""{"visits":[{"note":"a","photo":[{"name":"s.jpg","key":"k"},"f1"]},{"photo":["f2"]}],"x":1}"""), ids)
  }

  @Test fun aLandedFileTakesItsPlaceholdersPlaceAndNoOtherIsTouched() {
    val d = obj("""{"name":"p.jpg","key":"k2"}""")
    val out = PendingFiles.resolve(answer, "f1", d)
    assertEquals(setOf("f2"), PendingFiles.all(out))
    assertEquals(obj("""{"visits":[{"note":"a","photo":[{"name":"s.jpg","key":"k"},{"name":"p.jpg","key":"k2"}]},{"photo":[{"pendingFile":"f2"}]}],"x":1}"""), out)
  }

  @Test fun resolveAllSwapsEveryNamedFile() {
    val out = PendingFiles.resolveAll(answer, mapOf("f1" to obj("""{"key":"a"}"""), "f2" to obj("""{"key":"b"}""")))
    assertFalse(PendingFiles.hasAny(out))
  }

  @Test fun takingAFileOffRemovesItsPlaceholder() {
    val out = PendingFiles.remove(answer, "f2")
    assertEquals(setOf("f1"), PendingFiles.all(out))
  }
}
