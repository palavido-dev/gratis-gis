// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.forms.model.QuestionKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Kotlin values to engine JSON for every phase 1 type. */
class AnswerCodecTest {

  @Test
  fun textKindsKeepTheStringAndBlankMeansNoAnswer() {
    for (k in listOf(QuestionKind.TEXT, QuestionKind.MULTILINE, QuestionKind.EMAIL, QuestionKind.URL, QuestionKind.PHONE)) {
      val v = AnswerCodec.fromText(k, "hello world") as JsonPrimitive
      assertTrue(v.isString)
      assertEquals("hello world", v.content)
      assertNull(AnswerCodec.fromText(k, "   "))
      assertNull(AnswerCodec.fromText(k, ""))
    }
  }

  @Test
  fun integerBecomesANumberAndAnythingElseStaysTextForTheEngineToRefuse() {
    val ok = AnswerCodec.fromText(QuestionKind.INTEGER, " 42 ") as JsonPrimitive
    assertFalse(ok.isString)
    assertEquals(42L, ok.longOrNull)
    val bad = AnswerCodec.fromText(QuestionKind.INTEGER, "4.5") as JsonPrimitive
    assertTrue(bad.isString)
    assertEquals("4.5", bad.content)
  }

  @Test
  fun decimalKeepsWholeNumbersWholeAndFractionsFractional() {
    assertEquals(7L, (AnswerCodec.fromText(QuestionKind.NUMBER, "7") as JsonPrimitive).longOrNull)
    assertEquals(3.25, (AnswerCodec.fromText(QuestionKind.NUMBER, "3.25") as JsonPrimitive).doubleOrNull!!, 0.0)
    assertTrue((AnswerCodec.fromText(QuestionKind.NUMBER, "abc") as JsonPrimitive).isString)
    assertTrue((AnswerCodec.fromText(QuestionKind.NUMBER, "NaN") as JsonPrimitive).isString)
  }

  @Test
  fun booleanChoiceAndMultipleChoice() {
    assertEquals(true, (AnswerCodec.fromBoolean(true) as JsonPrimitive).booleanOrNull)
    assertEquals(false, (AnswerCodec.fromBoolean(false) as JsonPrimitive).booleanOrNull)
    assertNull(AnswerCodec.fromBoolean(null))
    assertEquals("pool", (AnswerCodec.fromChoice("pool") as JsonPrimitive).content)
    assertNull(AnswerCodec.fromChoice(null))
    val many = AnswerCodec.fromChoices(listOf("a", "b")) as JsonArray
    assertEquals(listOf("a", "b"), AnswerCodec.toChoices(many))
    assertNull(AnswerCodec.fromChoices(emptyList()))
  }

  @Test
  fun dateTimeAndDateTimeUseTheFormsTheEngineChecks() {
    assertEquals("2026-03-07", (AnswerCodec.date(2026, 3, 7) as JsonPrimitive).content)
    assertEquals("09:05", (AnswerCodec.time(9, 5) as JsonPrimitive).content)
    assertEquals("2026-03-07T09:05", (AnswerCodec.dateTime("2026-03-07", "09:05") as JsonPrimitive).content)
    val ny = java.time.ZoneId.of("America/New_York")
    assertEquals("2026-12-06T14:40:00-05:00", (AnswerCodec.dateTimeWithOffset("2026-12-06", "14:40", ny) as JsonPrimitive).content)
    assertEquals("2026-07-06T14:40:00-04:00", (AnswerCodec.dateTimeWithOffset("2026-07-06", "14:40", ny) as JsonPrimitive).content)
    assertEquals("2026-12-06" to "14:40", AnswerCodec.localDateTimeParts("2026-12-06T19:40:00Z", ny))
    assertEquals("2026-12-06" to "09:05", AnswerCodec.localDateTimeParts("2026-12-06T09:05", ny))
    assertEquals("2026-11-30" to "00:00", AnswerCodec.localDateTimeParts("2026-11-30", ny))
    assertTrue(Regex("^\\d{4}-\\d{2}-\\d{2}$").matches((AnswerCodec.date(5, 1, 2) as JsonPrimitive).content))
  }

  @Test
  fun photosAreAnArrayOfBlobIds() {
    val v = AnswerCodec.fromBlobIds(listOf("b1", "b2"))
    assertEquals(listOf("b1", "b2"), AnswerCodec.toBlobIds(v))
    assertNull(AnswerCodec.fromBlobIds(emptyList()))
  }

  @Test
  fun backToTextForControls() {
    assertEquals("", AnswerCodec.toText(null))
    assertEquals("12", AnswerCodec.toText(JsonPrimitive(12)))
    assertEquals("a, b", AnswerCodec.toText(AnswerCodec.fromChoices(listOf("a", "b"))))
    assertEquals(true, AnswerCodec.toBoolean(JsonPrimitive(true)))
    assertNull(AnswerCodec.toBoolean(null))
  }

  @Test
  fun aLocationIsLatLngNumbersAndKeepsWhatIsNotANumber() {
    assertEquals(
      kotlinx.serialization.json.JsonObject(mapOf("lat" to JsonPrimitive(38.5), "lng" to JsonPrimitive(-78.25))),
      AnswerCodec.geopoint(" 38.5 ", "-78.25"),
    )
    assertEquals(
      kotlinx.serialization.json.JsonObject(mapOf("lat" to JsonPrimitive("abc"), "lng" to JsonPrimitive(1.0))),
      AnswerCodec.geopoint("abc", "1"),
    )
    // Half an answer is still an answer; the engine says what is missing.
    assertEquals(
      kotlinx.serialization.json.JsonObject(mapOf("lat" to JsonPrimitive(1.0), "lng" to JsonPrimitive(""))),
      AnswerCodec.geopoint("1", ""),
    )
    assertEquals(null, AnswerCodec.geopoint("", " "))
    assertEquals("38.5" to "-78.25", AnswerCodec.geopointText(AnswerCodec.geopoint("38.5", "-78.25")))
    assertEquals("" to "", AnswerCodec.geopointText(null))
  }

  @Test
  fun aPickedNumberIsWholeWhenItIsWhole() {
    assertEquals(JsonPrimitive(4L), AnswerCodec.fromNumber(4.0))
    assertEquals(JsonPrimitive(2.5), AnswerCodec.fromNumber(2.5))
    assertEquals(JsonPrimitive(0L), AnswerCodec.fromNumber(0.0))
    assertNull(AnswerCodec.fromNumber(null))
    assertNull(AnswerCodec.fromNumber(Double.NaN))
    assertEquals(4.0, AnswerCodec.toNumber(JsonPrimitive(4L))!!, 0.0)
    assertNull(AnswerCodec.toNumber(null))
    assertNull(AnswerCodec.toNumber(JsonPrimitive("abc")))
  }

  @Test
  fun consentStoresWhenItWasTicked() {
    val now = java.time.Instant.parse("2026-12-23T18:00:00.123456Z")
    val ticked = AnswerCodec.acknowledge(true, "I consent", "I agree", now) as kotlinx.serialization.json.JsonObject
    assertEquals(JsonPrimitive(true), ticked["acknowledged"])
    assertEquals(JsonPrimitive("2026-12-23T18:00:00.123Z"), ticked["at"])
    assertEquals(JsonPrimitive("I consent"), ticked["body"])
    assertEquals(JsonPrimitive("I agree"), ticked["agreeLabel"])
    assertEquals(true, AnswerCodec.toAcknowledged(ticked))
    assertEquals("2026-12-23T18:00:00.123Z", AnswerCodec.acknowledgedAt(ticked))
    val unticked = AnswerCodec.acknowledge(false)
    assertEquals(false, AnswerCodec.toAcknowledged(unticked))
    assertNull(AnswerCodec.acknowledgedAt(unticked))
    assertEquals(false, AnswerCodec.toAcknowledged(null))
  }

  @Test
  fun nameAndAddressPartsLeaveEmptyOnesOut() {
    val answer = AnswerCodec.fromParts(mapOf("first" to "Ana", "middle" to "", "last" to "Ruiz"))
    assertEquals(mapOf("first" to "Ana", "last" to "Ruiz"), AnswerCodec.toParts(answer))
    assertNull(AnswerCodec.fromParts(mapOf("first" to "", "last" to "")))
    assertNull(AnswerCodec.fromParts(emptyMap()))
    assertEquals(emptyMap<String, String>(), AnswerCodec.toParts(null))
  }

  @Test
  fun aTickedConsentShowsLocalTimeNotTheUtcDate() {
    // 5 PM Pacific on Dec 23 is already Dec 24 in UTC.
    val shown = org.gratisgis.field.feature.forms.ui.tickedAtText(
      "2026-12-24T01:00:00.000Z",
      java.time.ZoneId.of("America/Los_Angeles"),
      java.util.Locale.US,
    )
    assertEquals(true, shown.contains("Dec 23, 2026"))
    assertEquals("not a date", org.gratisgis.field.feature.forms.ui.tickedAtText("not a date"))
  }

  @Test
  fun aGridAnswerKeepsEveryRowKeyAndDropsEmptyOnes() {
    val stored = kotlinx.serialization.json.buildJsonObject {
      put("r1", JsonPrimitive("a"))
      put("gone", JsonPrimitive(3))
      put("blank", JsonPrimitive(""))
    }
    val rows = AnswerCodec.toRows(stored)
    assertEquals(setOf("r1", "gone"), rows.keys)
    val back = AnswerCodec.fromRows(rows + ("r2" to JsonPrimitive("b")) - "r1") as kotlinx.serialization.json.JsonObject
    assertEquals(setOf("gone", "r2"), back.keys)
    // Clearing the last row leaves {} (as the web does), not no answer.
    assertEquals(emptySet<String>(), (AnswerCodec.fromRows(emptyMap()) as kotlinx.serialization.json.JsonObject).keys)
    assertTrue(AnswerCodec.toRows(null).isEmpty())
  }
}
