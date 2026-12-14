// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.junit.Assert.assertEquals
import org.junit.Test

class HeldFilesTest {
  private val me = AccountScope("u1", "https://portal.test/api")

  private fun blob(id: String, key: String?, name: String, state: String, owner: String = "u1") = BlobEntity(
    id, "c1", "dl1", "main", "g1", key, name, "application/octet-stream", 3, "/x", "2026-12-13T00:00:00Z",
    owner, "https://portal.test/api", state, 0, null, null, null, null,
  )

  @Test
  fun queuedFilesGroupByQuestionAndSkipHeldRejectedOthersAndLayerAttachments() {
    val held = HeldFiles.load(
      listOf(
        blob("p1", "photos", "a.jpg", BlobStates.PENDING),
        blob("v1", "voice", "note.m4a", BlobStates.PENDING),
        blob("f1", "report", "repair.pdf", BlobStates.INSERT_SENT),
        blob("h1", "report", "unsaved.pdf", BlobStates.HELD),
        blob("r1", "photos", "bad.jpg", BlobStates.REJECTED),
        blob("o1", "photos", "theirs.jpg", BlobStates.PENDING, owner = "u2"),
        blob("l1", null, "loose.jpg", BlobStates.PENDING),
      ),
      me,
    )
    assertEquals(mapOf("photos" to listOf("p1"), "voice" to listOf("v1"), "report" to listOf("f1")), held.ids)
    assertEquals("repair.pdf", held.names["f1"])
  }

  @Test
  fun mergingKeepsStoredDescriptorsFirstAndAddsIds() {
    val held = HeldFiles(mapOf("photos" to listOf("p1"), "voice" to listOf("v1")), mapOf("p1" to "a.jpg", "v1" to "note.m4a"))
    val stored = Json.parseToJsonElement("""{"photos":[{"name":"old.jpg"}],"name":"Picnic shelter"}""").jsonObject
    val merged = held.mergedInto(stored)
    assertEquals(JsonArray(listOf(Json.parseToJsonElement("""{"name":"old.jpg"}"""), JsonPrimitive("p1"))), merged["photos"])
    assertEquals(JsonArray(listOf(JsonPrimitive("v1"))), merged["voice"])
    assertEquals(JsonPrimitive("Picnic shelter"), merged["name"])
  }
}
