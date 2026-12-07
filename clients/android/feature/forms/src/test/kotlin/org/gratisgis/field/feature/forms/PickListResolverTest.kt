// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.forms.model.FormChoice
import org.gratisgis.field.feature.forms.model.PickListResolver
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class PickListResolverTest {

  private val schema = Json.parseToJsonElement(
    """{"title":"T","questions":[
      {"id":"a","type":"select-one","label":"A","choices":[],"pickListId":"p1"},
      {"id":"b","type":"select-many","label":"B","pickListId":"p2"},
      {"id":"c","type":"select-one","label":"C","pickListId":"p1","choices":[{"value":"mine","label":"Mine"}]},
      {"id":"g","type":"group","label":"G","children":[
        {"id":"d","type":"select-one","label":"D","choices":[],"pickListId":"p3"}
      ]},
      {"id":"r","type":"group","label":"R","repeat":{"min":0},"children":[
        {"id":"e","type":"select-one","label":"E","pickListId":"p1"}
      ]}
    ]}""",
  ).jsonObject

  private fun choicesOf(el: JsonObject, id: String): List<String> {
    fun find(arr: JsonArray): JsonObject? {
      for (e in arr) {
        val o = e.jsonObject
        if ((o["id"] as JsonPrimitive).content == id) return o
        (o["children"] as? JsonArray)?.let { c -> find(c)?.let { return it } }
      }
      return null
    }
    val q = find(el["questions"]!!.jsonArray) ?: error("no $id")
    return q["choices"]?.jsonArray.orEmpty().map { (it.jsonObject["value"] as JsonPrimitive).content }
  }

  @Test
  fun listsOnlyTheQuestionsThatNeedChoices() {
    assertEquals(setOf("p1", "p2", "p3"), PickListResolver.referencedIds(schema))
  }

  @Test
  fun fillsChoicesAtEveryDepthAndLeavesHandWrittenOnesAlone() {
    val lists = mapOf(
      "p1" to listOf(FormChoice("x", "X"), FormChoice("y", "Y")),
      "p2" to listOf(FormChoice("m", "M")),
      "p3" to listOf(FormChoice("z", "Z")),
    )
    val out = PickListResolver.resolve(schema, lists)
    assertEquals(listOf("x", "y"), choicesOf(out, "a"))
    assertEquals(listOf("m"), choicesOf(out, "b"))
    assertEquals(listOf("mine"), choicesOf(out, "c"))
    assertEquals(listOf("z"), choicesOf(out, "d"))
    assertEquals(listOf("x", "y"), choicesOf(out, "e"))
  }

  @Test
  fun aListThatIsNotOnTheDeviceLeavesTheQuestionEmpty() {
    val out = PickListResolver.resolve(schema, mapOf("p2" to listOf(FormChoice("m", "M"))))
    assertEquals(emptyList<String>(), choicesOf(out, "a"))
    assertEquals(listOf("m"), choicesOf(out, "b"))
  }

  @Test
  fun noListsReturnsTheSchemaItself() {
    assertSame(schema, PickListResolver.resolve(schema, emptyMap()))
  }

  @Test
  fun readsEntriesOfCachedPickListData() {
    val data = Json.parseToJsonElement(
      """{"version":3,"entries":[{"code":"a","label":"Alpha"},{"code":"b"},{"label":"no code"},7]}""",
    ).jsonObject
    assertEquals(listOf(FormChoice("a", "Alpha"), FormChoice("b", "b")), PickListResolver.choicesOf(data))
  }
}
