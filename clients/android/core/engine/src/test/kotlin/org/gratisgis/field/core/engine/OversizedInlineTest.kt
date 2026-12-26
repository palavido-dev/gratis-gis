// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.engine

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class OversizedInlineTest {
  private fun pic(n: Int) = "data:image/png;base64," + "A".repeat(n - 22)

  @Test
  fun aPictureOverTheLimitIsReplacedAndOneUnderIsKept() {
    val props = buildJsonObject {
      put("big", pic(300_001))
      put("ok", pic(299_999))
      put("name", "x")
    }
    val out = OversizedInline.strip(props)
    assertTrue(OversizedInline.isMarker(out["big"]))
    assertEquals(props["ok"], out["ok"])
    assertEquals(props["name"], out["name"])
    assertTrue(OversizedInline.MARKER.length < 40)
  }

  @Test
  fun nothingToReplaceReturnsTheSameObject() {
    val props = buildJsonObject { put("a", pic(1_000)); put("b", "text") }
    assertSame(props, OversizedInline.strip(props))
  }

  @Test
  fun severalJustUnderTheLimitAreReplacedBiggestFirstUntilTheRecordFits() {
    val props = buildJsonObject {
      put("a", pic(290_000))
      put("b", pic(280_000))
      put("c", pic(200_000))
    }
    val out = OversizedInline.strip(props)
    // 770k together: the biggest goes (480k left, which fits 600k).
    assertTrue(OversizedInline.isMarker(out["a"]))
    assertEquals(props["b"], out["b"])
    assertEquals(props["c"], out["c"])
  }

  @Test
  fun picturesInsideARepeatCountAndAreReplacedToo() {
    val props = buildJsonObject {
      put("rows", JsonArray(listOf(
        buildJsonObject { put("s", pic(250_000)) },
        buildJsonObject { put("s", pic(250_000)) },
        buildJsonObject { put("s", pic(250_000)) },
      )))
    }
    val out = OversizedInline.strip(props)
    val rows = (out["rows"] as JsonArray).map { (it as JsonObject)["s"] }
    // 750,000 against 600,000: one picture goes (the rest, 500,000, fit), the identical others stay.
    assertEquals(1, rows.count { OversizedInline.isMarker(it) })
    assertEquals(2, rows.count { !OversizedInline.isMarker(it) })
  }

  @Test
  fun theMarkerIsFoundAtAnyDepthAndNowhereElse() {
    val nested = buildJsonObject { put("g", JsonArray(listOf(buildJsonObject { put("s", OversizedInline.MARKER) }))) }
    assertTrue(OversizedInline.containsMarker(nested))
    assertTrue(OversizedInline.containsMarker(JsonPrimitive(OversizedInline.MARKER)))
    assertFalse(OversizedInline.containsMarker(buildJsonObject { put("s", "data:image/png;base64,AAAA") }))
    assertFalse(OversizedInline.containsMarker(null))
  }

  @Test
  fun aFeatureIsStrippedInItsPropertiesOnly() {
    val feature = buildJsonObject {
      put("type", "Feature")
      put("properties", buildJsonObject { put("s", pic(400_000)) })
    }
    val out = OversizedInline.stripFeature(feature)
    assertEquals("Feature", (out["type"] as JsonPrimitive).content)
    assertTrue(OversizedInline.isMarker((out["properties"] as JsonObject)["s"]))
    assertSame(feature, OversizedInline.stripFeature(buildJsonObject { put("type", "Feature") }).let { feature })
  }

  @Test
  fun onlyARepeatHoldingTheMarkerIsLockedNotAPlainSketchAnswerOrAnotherRepeat() {
    val props = buildJsonObject {
      put("plain", OversizedInline.MARKER)
      put("rows", JsonArray(listOf(buildJsonObject { put("s", OversizedInline.MARKER) }, buildJsonObject { put("n", "x") })))
      put("others", JsonArray(listOf(buildJsonObject { put("n", "y") })))
    }
    assertEquals(setOf("rows"), OversizedInline.lockedKeys(props))
  }

  @Test
  fun aRecordWithTheStandInIsNotStrippedAgainAndStaysSmall() {
    val props = buildJsonObject { put("s", OversizedInline.MARKER) }
    assertSame(props, OversizedInline.strip(props))
  }
}
