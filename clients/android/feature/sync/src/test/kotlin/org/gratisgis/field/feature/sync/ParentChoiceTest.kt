// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ParentChoiceTest {
  private fun read(s: String) = ParentChoices.read(Json.parseToJsonElement(s))

  @Test
  fun readsReasonCopyAndKeepsNumberKeysAsNumbers() {
    val c = read("""[{"ruleId":"r","field":"park_gid","reason":"several","candidates":[{"key":7,"label":"A","copy":{"park_name":"A"}}]}]""").single()
    assertEquals(ParentChoiceReason.Several, c.reason)
    assertEquals(JsonPrimitive(7), c.candidates.single().key)
    assertEquals(mapOf("park_name" to JsonPrimitive("A")), c.candidates.single().copy)
  }

  @Test
  fun keepsGivenOrderWithoutDistancesAndSortsWhenAllHaveOne() {
    val none = read("""[{"ruleId":"r","field":"f","candidates":[{"key":"z","label":"Z"},{"key":"y","label":"Y"}]}]""").single()
    assertEquals(listOf("z", "y"), none.candidates.map { it.key.content })
    val all = read("""[{"ruleId":"r","field":"f","candidates":[{"key":"b","label":"B","distanceM":90},{"key":"a","label":"A","distanceM":40},{"key":"a","label":"again","distanceM":40}]}]""").single()
    assertEquals(listOf("a", "b"), all.candidates.map { it.key.content })
  }

  @Test
  fun keepsAnEntryWithNoCandidatesAndDropsMalformedOnes() {
    assertEquals(0, read("""[{"ruleId":"r","field":"f","candidates":[]}]""").single().candidates.size)
    assertTrue(read("""[null, 3, {"ruleId":1,"field":"x"}, {"ruleId":"r","field":""}]""").isEmpty())
    assertTrue(ParentChoices.read(null).isEmpty())
  }

  @Test
  fun applySetsKeyAndCopiedFieldsAndStillMissingSeesBlank() {
    val c = read("""[{"ruleId":"r","field":"park_gid","candidates":[{"key":"abc","label":"Alpha","copy":{"park_name":"Alpha"}}]}]""").single()
    val next = ParentChoices.apply(mapOf("name" to JsonPrimitive("Bench")), c, c.candidates.single())
    assertEquals(JsonPrimitive("abc"), next["park_gid"])
    assertEquals(JsonPrimitive("Alpha"), next["park_name"])
    assertTrue(ParentChoices.stillMissing(emptyMap(), c))
    assertTrue(ParentChoices.stillMissing(mapOf("park_gid" to JsonPrimitive(" ")), c))
    assertFalse(ParentChoices.stillMissing(next, c))
  }

  @Test
  fun formatsDistance() {
    assertEquals("120 m", ParentChoices.distanceMetres(119.6))
    assertEquals("1.4 km", ParentChoices.distanceMetres(1400.0))
  }
}
