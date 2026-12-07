// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import java.util.Locale
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MeasureTest {
  // 0.001 degree of latitude is about 111.2 m anywhere.
  private val north = listOf(LatLon(40.0, -100.0), LatLon(40.001, -100.0))

  @Test
  fun aLineIsMeasuredAlongItsLegs() {
    assertEquals(111.2, Measure.lengthMetres(north), 0.5)
    assertEquals(222.4, Measure.lengthMetres(north + LatLon(40.002, -100.0)), 1.0)
  }

  @Test
  fun aSquareOfAboutAHectareIsAboutAHectare() {
    // 100 m by 100 m at 40 N: 0.0008983 deg of latitude, 0.001173 deg of longitude.
    val dLat = 100 / 111_195.0
    val dLon = 100 / (111_195.0 * Math.cos(Math.toRadians(40.0)))
    val ring = listOf(LatLon(40.0, -100.0), LatLon(40.0 + dLat, -100.0), LatLon(40.0 + dLat, -100.0 + dLon), LatLon(40.0, -100.0 + dLon))
    assertEquals(10_000.0, Measure.areaSquareMetres(ring), 100.0)
  }

  @Test
  fun tooFewVerticesHaveNoSize() {
    assertEquals(0.0, Measure.lengthMetres(listOf(LatLon(1.0, 1.0))), 0.0)
    assertEquals(0.0, Measure.areaSquareMetres(north), 0.0)
    assertNull(Measure.describe(GeometryKind.Line, listOf(LatLon(1.0, 1.0))))
    assertNull(Measure.describe(GeometryKind.Polygon, north))
    assertNull(Measure.describe(GeometryKind.Point, north))
  }

  @Test
  fun sizesReadInTheUnitAPersonWouldSay() {
    val uk = Locale.UK
    assertEquals("850 m", Measure.formatLength(850.0, uk))
    assertEquals("1.24 km", Measure.formatLength(1240.0, uk))
    assertEquals("420 m²", Measure.formatArea(420.0, uk))
    assertEquals("1.25 ha", Measure.formatArea(12_500.0, uk))
    assertEquals("2.40 km²", Measure.formatArea(2_400_000.0, uk))
  }

  @Test
  fun aUsReaderGetsFeetMilesAndAcres() {
    val us = Locale.US
    assertEquals(Measure.System.Imperial, Measure.systemFor(us))
    assertEquals(Measure.System.Metric, Measure.systemFor(Locale.UK))
    assertEquals("328 ft", Measure.formatLength(100.0, us))
    assertEquals("0.77 mi", Measure.formatLength(1240.0, us))
    assertEquals("1,076 ft²", Measure.formatArea(100.0, us))
    assertEquals("3.09 ac", Measure.formatArea(12_500.0, us))
    assertEquals("1.20 mi²", Measure.formatArea(3_100_000.0, us))
  }

  @Test
  fun imperialReadsTheSameShapeAsMetric() {
    // 1 ha is 2.47 ac and 1 km is 0.62 mi: the unit changes, the size does not.
    assertEquals("2.47 ac", Measure.formatArea(10_000.0, Locale.US))
    assertEquals("0.62 mi", Measure.formatLength(1000.0, Locale.US))
  }
}
