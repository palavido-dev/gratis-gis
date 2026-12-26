// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Test

class RankingOrderTest {
  private fun q(max: Int? = null): FormQuestion {
    val cap = max?.let { ""","maxRanked":$it""" }.orEmpty()
    val json = """{"title":"T","questions":[{"id":"r","type":"ranking","label":"R"$cap,"choices":[
      {"value":"a","label":"A"},{"value":"b","label":"B"},{"value":"c","label":"C"}]}]}"""
    return FormModelParser.parse(Json.parseToJsonElement(json).jsonObject).questions.single()
  }

  @Test
  fun aRemovedChoiceStaysSoItCanBeTakenOutAndRepeatsGo() {
    assertEquals(listOf("c", "zzz", "a"), RankingOrder.of(q(), listOf("c", "zzz", "a", "c")))
    assertEquals(false, RankingOrder.isChoice(q(), "zzz"))
    assertEquals(true, RankingOrder.isChoice(q(), "a"))
    assertEquals(listOf("c", "a"), RankingOrder.remove(RankingOrder.of(q(), listOf("c", "zzz", "a")), "zzz"))
  }

  @Test
  fun anAnswerLongerThanALoweredMaximumStaysWholeAndNothingMoreCanBeAdded() {
    val ranked = RankingOrder.of(q(2), listOf("a", "b", "c"))
    assertEquals(listOf("a", "b", "c"), ranked)
    assertEquals(ranked, RankingOrder.add(q(2), ranked, "a"))
    assertEquals(listOf("a", "b"), RankingOrder.remove(ranked, "c"))
  }

  @Test
  fun addingGoesAtTheEndAndStopsAtTheCap() {
    assertEquals(listOf("b", "a"), RankingOrder.add(q(), listOf("b"), "a"))
    assertEquals("already ranked", listOf("b"), RankingOrder.add(q(), listOf("b"), "b"))
    assertEquals("not a choice", listOf("b"), RankingOrder.add(q(), listOf("b"), "x"))
    assertEquals("the cap", listOf("a", "b"), RankingOrder.add(q(2), listOf("a", "b"), "c"))
    assertEquals(3, RankingOrder.cap(q()))
    assertEquals(2, RankingOrder.cap(q(2)))
  }

  @Test
  fun movingAndRemoving() {
    assertEquals(listOf("b", "a", "c"), RankingOrder.move(listOf("a", "b", "c"), 1, 0))
    assertEquals(listOf("a", "c", "b"), RankingOrder.move(listOf("a", "b", "c"), 1, 2))
    assertEquals("past the end", listOf("a", "b"), RankingOrder.move(listOf("a", "b"), 1, 2))
    assertEquals("before the start", listOf("a", "b"), RankingOrder.move(listOf("a", "b"), 0, -1))
    assertEquals(listOf("a", "c"), RankingOrder.remove(listOf("a", "b", "c"), "b"))
  }
}
