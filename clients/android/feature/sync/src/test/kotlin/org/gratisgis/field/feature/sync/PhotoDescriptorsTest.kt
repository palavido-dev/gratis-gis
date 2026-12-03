// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test

class PhotoDescriptorsTest {
  private fun arr(text: String) = Json.parseToJsonElement(text) as JsonArray
  private fun keys(a: JsonArray) = a.map { it.jsonObject["key"]!!.jsonPrimitive.content }

  @Test
  fun existingDescriptorsComeFirstThenTheNewOnes() {
    val out = PhotoDescriptors.merge(arr("""[{"key":"a"}]"""), arr("""[{"key":"b"}]"""))
    assertEquals(listOf("a", "b"), keys(out))
  }

  @Test
  fun aNewDescriptorWithAKeyAlreadyThereIsLeftOut() {
    val out = PhotoDescriptors.merge(arr("""[{"key":"a"}]"""), arr("""[{"key":"a"},{"key":"c"}]"""))
    assertEquals(listOf("a", "c"), keys(out))
  }

  @Test
  fun noExistingValueMeansJustTheNewOnes() {
    assertEquals(listOf("x"), keys(PhotoDescriptors.merge(null, arr("""[{"key":"x"}]"""))))
  }

  @Test
  fun anExistingValueStoredAsJsonTextIsRead() {
    val text = JsonPrimitive("""[{"key":"a"}]""")
    assertEquals(listOf("a", "b"), keys(PhotoDescriptors.merge(text, arr("""[{"key":"b"}]"""))))
  }
}
