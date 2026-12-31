// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RelatedRowsTest {
  private fun row(id: String, s: String, pending: Boolean = false) = RelatedRow(id, Json.parseToJsonElement(s).jsonObject, pending)

  @Test
  fun unsentFirstThenNewestBySortFieldThenCreated() {
    val rows = listOf(
      row("old", """{"visited_at":"2026-01-01T10:00:00Z"}"""),
      row("blank", """{"visited_at":null,"_created_at":"2026-12-01T00:00:00Z"}"""),
      row("new", """{"visited_at":"2026-06-01T10:00:00Z"}"""),
      row("mine", """{"visited_at":"2020-01-01T00:00:00Z"}""", pending = true),
    )
    assertEquals(listOf("mine", "new", "old", "blank"), RelatedRows.order(rows, "visited_at").map { it.globalId })
    val byCreated = listOf(
      row("a", """{"_created_at":"2026-01-01T00:00:00Z"}"""),
      row("b", """{"_created_at":"2026-03-01T00:00:00Z"}"""),
    )
    assertEquals(listOf("b", "a"), RelatedRows.order(byCreated, null).map { it.globalId })
  }

  @Test
  fun datesWithMixedOffsetsSortAsMoments() {
    // 19:40Z is 14:40 at -05:00, so the 15:00 local visit is the newer one, though it sorts first as text.
    val rows = listOf(
      row("utc", """{"at":"2026-12-06T19:40:00Z"}"""),
      row("local", """{"at":"2026-12-06T15:00:00-05:00"}"""),
      row("day", """{"at":"2026-12-05"}"""),
    )
    assertEquals(listOf("local", "utc", "day"), RelatedRows.order(rows, "at").map { it.globalId })
    assertEquals(RelatedRows.moment("2026-12-06T19:40:00Z"), RelatedRows.moment("2026-12-06T14:40:00-05:00"))
    assertEquals(null, RelatedRows.moment("Outfall 12"))
  }

  @Test
  fun numbersSortAsNumbers() {
    val rows = listOf(row("9", """{"n":9}"""), row("10", """{"n":10}"""), row("2", """{"n":2}"""))
    assertEquals(listOf("10", "9", "2"), RelatedRows.order(rows, "n").map { it.globalId })
  }

  @Test
  fun theTitleIsTheFirstPlainValue() {
    val p = Json.parseToJsonElement(
      """{"_global_id":"x","site_gid":"6f1c2a7e-0b1d-4c2e-9f3a-1b2c3d4e5f60","photos":["a"],"blank":"","name":"Outfall 12","n":3}""",
    ).jsonObject
    assertEquals("Outfall 12", RelatedRows.title(p))
    assertNull(RelatedRows.title(Json.parseToJsonElement("""{"_a":"x"}""").jsonObject))
    val long = "x".repeat(80)
    assertEquals(60, RelatedRows.title(Json.parseToJsonElement("""{"a":"$long"}""").jsonObject)!!.length)
  }

  @Test
  fun aNumberOrAYesNoIsNeverATitle() {
    val p = Json.parseToJsonElement("""{"flow":7,"ok":true,"weather":"None"}""").jsonObject
    assertEquals("None", RelatedRows.title(p))
    assertNull(RelatedRows.title(Json.parseToJsonElement("""{"flow":7,"ok":true}""").jsonObject))
  }

  @Test
  fun theFormsFieldOrderDecidesTheFirstTextAnswer() {
    // Stored keys come back shortest first ("ok" before "culvert_state"); the form asks culvert_state first.
    val p = Json.parseToJsonElement("""{"ok":"Open","culvert_state":"Culvert clear","zz":"Last"}""").jsonObject
    val fields = """[{"name":"culvert_state"},{"name":"ok"}]"""
    assertEquals("Culvert clear", RelatedRows.title(p, fields))
    assertEquals("Open", RelatedRows.title(p))
    // A name field still wins, and a property not in the field list follows the declared ones.
    val q = Json.parseToJsonElement("""{"ok":"Open","name":"SW-03"}""").jsonObject
    assertEquals("SW-03", RelatedRows.title(q, fields))
  }

  @Test
  fun aDateIsNeverATitle() {
    val p = Json.parseToJsonElement("""{"visit":"2026-12-08T14:40:00Z","day":"2026-12-08","notes":"Culvert clear"}""").jsonObject
    assertEquals("Culvert clear", RelatedRows.title(p))
    assertNull(RelatedRows.title(Json.parseToJsonElement("""{"visit":"2026-12-08 14:40"}""").jsonObject))
  }

  @Test
  fun aNameFieldWinsOverAnEarlierValue() {
    val p = Json.parseToJsonElement("""{"code":"S-04","name":"Potrero Bridge"}""").jsonObject
    assertEquals("Potrero Bridge", RelatedRows.title(p))
  }

  @Test
  fun aVisitIsTitledByItsDateWithTheSamplerUnder() {
    val r = row("a", """{"weather":"None","flow":7,"visit_at":"2026-11-30T14:40:00Z","sampler":"I. Nguyen"}""")
    val fmt = { s: String -> if (s.startsWith("2026-11-30")) "Nov 30, 2:40 PM" else null }
    assertEquals("Nov 30, 2:40 PM", RelatedRows.rowTitle(r, "visit_at", "Sampling visit", fmt))
    assertEquals("I. Nguyen", RelatedRows.rowSubtitle(r, "visit_at", "sampler", fmt))
    // The summary is the date itself: it is not said twice.
    assertNull(RelatedRows.rowSubtitle(r, "visit_at", "visit_at", fmt))
    // No sort field: the row's first date still names it; with no date, its own first text, else its name.
    assertEquals("Nov 30, 2:40 PM", RelatedRows.rowTitle(r, null, "Sampling visit", fmt))
    assertEquals("None", RelatedRows.rowTitle(row("c", """{"weather":"None"}"""), null, "Sampling visit", fmt))
    assertEquals("Sampling visit", RelatedRows.rowTitle(row("b", """{"flow":7}"""), null, "Sampling visit", fmt))
  }

  @Test
  fun theSummaryShowsDatesInTheDevicesWords() {
    val r = row("a", """{"sampler":"Dana","at":"2026-06-01T10:00:00Z","none":null}""")
    assertEquals("Dana", RelatedRows.summary(r, "sampler"))
    assertEquals("June 1", RelatedRows.summary(r, "at") { "June 1" })
    assertEquals("2026-06-01T10:00:00Z", RelatedRows.summary(r, "at"))
    assertNull(RelatedRows.summary(r, "none"))
    assertNull(RelatedRows.summary(r, null))
  }

  @Test
  fun theRecordNameReadsAfterAdd() {
    assertEquals("sampling visit", RelatedRows.addName("Sampling visit", "en"))
    assertEquals("NPDES sample", RelatedRows.addName("NPDES sample", "en"))
    assertEquals("Probenahme", RelatedRows.addName("Probenahme", "de"))
    assertEquals("x", RelatedRows.addName("X", "fr"))
  }

  @Test
  fun theStandInForATooLargePictureNamesNothingAndSummarisesNothing() {
    val marker = org.gratisgis.field.core.engine.OversizedInline.MARKER
    val r = row("a", """{"sketch":"$marker","site":"Pool 4"}""")
    assertEquals("Pool 4", RelatedRows.title(r.properties))
    assertNull(RelatedRows.title(Json.parseToJsonElement("""{"sketch":"$marker"}""").jsonObject))
    assertNull(RelatedRows.summary(r, "sketch"))
  }
}
