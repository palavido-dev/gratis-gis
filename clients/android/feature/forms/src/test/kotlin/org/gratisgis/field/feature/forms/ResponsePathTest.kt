// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.forms.model.ResponsePath
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ResponsePathTest {

  private fun obj(text: String) = Json.parseToJsonElement(text).jsonObject

  @Test
  fun parsesIdsAndEntryPaths() {
    assertEquals(listOf(ResponsePath.Step("a")), ResponsePath.parse("a"))
    assertEquals(
      listOf(ResponsePath.Step("g", 2), ResponsePath.Step("x")),
      ResponsePath.parse("g[2].x"),
    )
    assertEquals(
      listOf(ResponsePath.Step("g", 0), ResponsePath.Step("h", 11), ResponsePath.Step("y")),
      ResponsePath.parse("g[0].h[11].y"),
    )
  }

  @Test
  fun refusesAnythingThatIsNotAPath() {
    for (bad in listOf("", "g[0]", "g.x", "g[a].x", "[0].x", "g[0]x", ".x")) {
      assertNull(bad, ResponsePath.parse(bad))
    }
  }

  @Test
  fun getReadsTopLevelAndEntryAnswers() {
    val r = obj("""{"n":1,"v":[{"t":"a"},{"t":"b","deep":[{"z":9}]}]}""")
    assertEquals(JsonPrimitive(1), ResponsePath.get(r, "n"))
    assertEquals(JsonPrimitive("b"), ResponsePath.get(r, "v[1].t"))
    assertEquals(JsonPrimitive(9), ResponsePath.get(r, "v[1].deep[0].z"))
    assertNull(ResponsePath.get(r, "v[5].t"))
    assertNull(ResponsePath.get(r, "missing"))
  }

  @Test
  fun setWritesAndClearsWithoutTouchingTheRest() {
    val r = obj("""{"n":1,"v":[{"t":"a"},{"t":"b"}]}""")
    val set = ResponsePath.set(r, "v[1].t", JsonPrimitive("c"))
    assertEquals(obj("""{"n":1,"v":[{"t":"a"},{"t":"c"}]}"""), set)
    val cleared = ResponsePath.set(set, "v[0].t", null)
    assertEquals(obj("""{"n":1,"v":[{},{"t":"c"}]}"""), cleared)
    assertEquals(obj("""{"v":[{"t":"a"},{"t":"b"}]}"""), ResponsePath.set(r, "n", null))
  }

  @Test
  fun aPathThatLeadsNowhereChangesNothing() {
    val r = obj("""{"v":[{"t":"a"}]}""")
    assertEquals(r, ResponsePath.set(r, "v[3].t", JsonPrimitive("x")))
    assertEquals(r, ResponsePath.set(r, "nope[0].t", JsonPrimitive("x")))
    assertEquals(r, ResponsePath.set(r, "bad[path", JsonPrimitive("x")))
  }

  @Test
  fun addAndRemoveEntries() {
    var r = obj("""{"n":1}""")
    r = ResponsePath.addEntry(r, "v")
    r = ResponsePath.addEntry(r, "v")
    assertEquals(2, ResponsePath.entryCount(r, "v"))
    r = ResponsePath.set(r, "v[0].t", JsonPrimitive("first"))
    r = ResponsePath.set(r, "v[1].t", JsonPrimitive("second"))
    r = ResponsePath.removeEntry(r, "v", 0)
    assertEquals(obj("""{"n":1,"v":[{"t":"second"}]}"""), r)
    assertEquals(r, ResponsePath.removeEntry(r, "v", 4))
  }

  @Test
  fun nestedGroupsCanGainEntries() {
    var r = obj("""{"v":[{"t":"a"}]}""")
    r = ResponsePath.addEntry(r, "v[0].deep")
    r = ResponsePath.set(r, "v[0].deep[0].z", JsonPrimitive(1))
    assertEquals(obj("""{"v":[{"t":"a","deep":[{"z":1}]}]}"""), r)
    assertEquals("v[0].", ResponsePath.entryPrefix("v", 0))
    assertEquals(JsonArray(listOf(obj("""{"z":1}"""))), ResponsePath.get(r, "v[0].deep"))
  }
}
