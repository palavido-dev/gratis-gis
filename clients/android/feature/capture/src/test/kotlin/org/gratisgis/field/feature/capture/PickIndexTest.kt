// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import org.gratisgis.field.feature.map.LatLon
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PickIndexTest {
  /** A parcel: a small square (so its text is long, as a real polygon's is) with a name, a number and a note. */
  private fun parcel(i: Int, lat: Double, lon: Double, note: String = ""): Pair<String, String> {
    val ring = (0..40).joinToString(",") { "[${lon + it * 0.00001},${lat + it * 0.00001}]" }
    return "id-$i" to """{"type":"Feature","geometry":{"type":"Polygon","coordinates":[[$ring]]},"properties":{"parcel_no":"$i","name":"Parcel $i","note":"$note"}}"""
  }

  @Test
  fun aLayerOfFiftyThousandFeaturesIsSearchedAndRankedFromTheIndexAlone() {
    val rows = (0 until 50_000).map { i ->
      // A grid across about 20 km; coordinates deliberately full of the digits 1 and 2.
      parcel(i, 35.0 + (i / 250) * 0.001, -80.0 + (i % 250) * 0.001, note = if (i == 31_234) "needs paint" else "")
    }
    val started = System.nanoTime()
    val index = PickIndex.from(rows.asSequence(), listOf("parcel_no", "name", "note"))
    val builtMs = (System.nanoTime() - started) / 1_000_000
    assertEquals(50_000, index.size)

    val near = LatLon(35.0, -80.0)
    val first = index.query("", near)
    assertEquals(PickAnswer.LIST_LIMIT, first.size)
    assertEquals("Parcel 0", first.first().name)

    // A value deep in the layer is found, and only it.
    assertEquals(listOf("id-31234"), index.query("paint", near).map { it.id })
    // The digits of the coordinates ("0.00001" and so on) do not match: only names and values do.
    assertEquals(0, index.query("0.00001", null).size)
    // "Parcel 4999" matches 4999, then the 5 digit ones that start with it (49990 to 49999), at most the limit.
    assertTrue(index.query("parcel 4999", null).map { it.id }.contains("id-4999"))

    // After it is built a search is quick; the numbers are generous so a slow machine does not flake.
    val t = System.nanoTime()
    repeat(20) { index.query("parcel 1", near) }
    val queryMs = (System.nanoTime() - t) / 1_000_000 / 20
    assertTrue("a search took $queryMs ms", queryMs < 500)
    assertTrue("building took $builtMs ms", builtMs < 60_000)
  }

  @Test
  fun withoutAFixTheListIsByNameAndAFeatureWithNoPlaceComesLastWithAFix() {
    val rows = sequenceOf(
      "b" to """{"type":"Feature","geometry":null,"properties":{"name":"Bravo"}}""",
      "a" to """{"type":"Feature","geometry":{"type":"Point","coordinates":[-80,36]},"properties":{"name":"Alpha"}}""",
      "c" to """{"type":"Feature","geometry":{"type":"Point","coordinates":[-80,35.001]},"properties":{"name":"Charlie"}}""",
    )
    val index = PickIndex.from(rows, listOf("name"))
    assertEquals(listOf("Alpha", "Bravo", "Charlie"), index.query("", null).map { it.name })
    assertEquals(listOf("Charlie", "Alpha", "Bravo"), index.query("", LatLon(35.0, -80.0)).map { it.name })
  }
}
