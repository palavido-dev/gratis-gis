// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.scan

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AssetLookupTest {
  private fun obj(text: String): JsonObject = Json.parseToJsonElement(text).jsonObject

  @Test fun `barcode questions are found at the top and in plain groups, not in repeating groups`() {
    val schema = obj(
      """{"questions":[
        {"id":"tag","type":"barcode"},
        {"id":"name","type":"text"},
        {"id":"g","type":"group","children":[{"id":"serial","type":"barcode"}]},
        {"id":"r","type":"group","repeat":true,"children":[{"id":"part","type":"barcode"}]}
      ]}""",
    )
    assertEquals(listOf("tag", "serial"), AssetLookup.barcodeQuestionIds(schema))
  }

  @Test fun `a form with no barcode question gives none`() {
    assertEquals(emptyList<String>(), AssetLookup.barcodeQuestionIds(obj("""{"questions":[{"id":"a","type":"text"}]}""")))
    assertEquals(emptyList<String>(), AssetLookup.barcodeQuestionIds(obj("{}")))
  }

  @Test fun `codes match ignoring spaces at the ends and letter case`() {
    assertTrue(AssetLookup.same(" mh-0042 ", "MH-0042"))
    assertFalse(AssetLookup.same("MH-0042", "MH-0043"))
    assertFalse(AssetLookup.same("", ""))
    assertFalse(AssetLookup.same("  ", "x"))
  }

  @Test fun `a UPC-A code matches its EAN-13 form either way round`() {
    assertTrue(AssetLookup.same("012345678905", "0012345678905"))
    assertTrue(AssetLookup.same("0012345678905", "012345678905"))
    assertFalse(AssetLookup.same("012345678905", "1012345678905"))
    assertFalse(AssetLookup.same("12345", "012345"))
  }

  @Test fun `a feature matches on any of its barcode fields`() {
    val props = obj("""{"tag":"A1","serial":"S-9","note":"S-10"}""")
    assertTrue(AssetLookup.matches(props, listOf("tag", "serial"), "s-9"))
    assertFalse(AssetLookup.matches(props, listOf("tag", "serial"), "S-10"))
    assertFalse(AssetLookup.matches(obj("""{"tag":null}"""), listOf("tag"), "A1"))
  }

  @Test fun `the center of a point is the point and of a line its middle`() {
    val p = AssetLookup.center(obj("""{"type":"Point","coordinates":[-81.6,38.3]}"""))
    assertNotNull(p)
    assertEquals(38.3, p!!.first, 1e-9)
    assertEquals(-81.6, p.second, 1e-9)
    val l = AssetLookup.center(obj("""{"type":"LineString","coordinates":[[-81.0,38.0],[-82.0,39.0]]}"""))!!
    assertEquals(38.5, l.first, 1e-9)
    assertEquals(-81.5, l.second, 1e-9)
    assertNull(AssetLookup.center(null))
  }

  @Test fun `LIKE characters in a code are escaped and odd codes skip the prefilter`() {
    assertEquals("A\\_1\\%\\\\", AssetLookup.likeEscaped("A_1%\\"))
    assertTrue(AssetLookup.canPrefilter("MH-0042"))
    assertFalse(AssetLookup.canPrefilter("a\"b"))
    assertFalse(AssetLookup.canPrefilter("café"))
  }

  @Test fun `a 13-digit code with a leading zero is searched as the 12-digit form so either stored form is found`() {
    assertEquals("012345678905", AssetLookup.searchText("0012345678905"))
    assertTrue("0012345678905".contains(AssetLookup.searchText("0012345678905")))
    assertEquals("1012345678905", AssetLookup.searchText("1012345678905"))
    assertEquals("MH-0042", AssetLookup.searchText("MH-0042"))
    assertEquals("012345678905", AssetLookup.searchText("012345678905"))
  }

  @Test fun `a value submitted through a bound form is found because the answer key is the property name`() {
    val schema = obj("""{"questions":[{"id":"asset_tag","type":"barcode"},{"id":"notes","type":"text"}]}""")
    // What a submitted feature looks like in the cache: the form's answers are its properties.
    val feature = obj("""{"type":"Feature","geometry":{"type":"Point","coordinates":[-81.6,38.3]},"properties":{"asset_tag":"MH-0042","notes":"ok","_global_id":"g1"}}""")
    val props = feature["properties"] as JsonObject
    assertTrue(AssetLookup.matches(props, AssetLookup.barcodeQuestionIds(schema), "mh-0042 "))
  }

  @Test fun `a portal search answer is read into features, skipping malformed entries`() {
    val body = """{"results":[
      {"id":"g1","properties":{"tag":"MH-1"},"point":[-81.6,38.3],"bbox":null},
      {"id":"g2","properties":{"tag":"MH-1"},"point":null},
      {"properties":{"tag":"no id"}},
      {"id":"g4"}
    ],"truncated":false}"""
    val out = AssetLookup.liveResults(body)
    assertEquals(listOf("g1", "g2"), out.map { it.globalId })
    val first = obj(out[0].featureJson)
    assertEquals(
      listOf(-81.6, 38.3),
      (first["geometry"] as JsonObject)["coordinates"]!!.let { c -> (c as kotlinx.serialization.json.JsonArray).map { (it as kotlinx.serialization.json.JsonPrimitive).content.toDouble() } },
    )
    assertTrue(AssetLookup.matches(first["properties"] as JsonObject, listOf("tag"), "mh-1"))
    assertEquals(kotlinx.serialization.json.JsonNull, obj(out[1].featureJson)["geometry"])
    assertEquals(emptyList<AssetLookup.LiveResult>(), AssetLookup.liveResults("not json"))
    assertEquals(emptyList<AssetLookup.LiveResult>(), AssetLookup.liveResults("{}"))
  }
}
