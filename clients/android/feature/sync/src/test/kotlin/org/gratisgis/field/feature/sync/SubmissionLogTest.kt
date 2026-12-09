// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SubmissionLogTest {
  private fun geometry(text: String) = Json.parseToJsonElement(text).jsonObject

  @Test
  fun aPointIsItsOwnCentre() {
    val (lat, lon) = SubmissionLog.centreOf(geometry("""{"type":"Point","coordinates":[-81.6,38.3]}"""))!!
    assertEquals(38.3, lat, 1e-9)
    assertEquals(-81.6, lon, 1e-9)
  }

  @Test
  fun aPolygonIsTheMiddleOfItsBox() {
    val g = geometry("""{"type":"Polygon","coordinates":[[[0,0],[4,0],[4,2],[0,2],[0,0]]]}""")
    val (lat, lon) = SubmissionLog.centreOf(g)!!
    assertEquals(1.0, lat, 1e-9)
    assertEquals(2.0, lon, 1e-9)
  }

  @Test
  fun noGeometryHasNoCentre() {
    assertNull(SubmissionLog.centreOf(null))
    assertNull(SubmissionLog.centreOf(geometry("""{"type":"Point","coordinates":[]}""")))
  }
}
