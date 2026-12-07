// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.map.LatLon
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NavigationTest {
  private fun geo(text: String) = Json.parseToJsonElement(text).jsonObject

  @Test
  fun aFixOlderThanTheStaleLimitIsNotSteeredBy() {
    val fix = org.gratisgis.field.core.location.GpsFix(lat = 1.0, lon = 2.0, accuracyM = 4.0, fixAtMs = 0, elapsedMs = 100_000)
    assertNotNull(Navigation.liveFix(fix, 100_000 + 9_000))
    assertNull(Navigation.liveFix(fix, 100_000 + 11_000))
    assertNull(Navigation.liveFix(null, 5))
  }

  @Test
  fun aDegreeOfLatitudeIsAbout111Km() {
    assertEquals(111_195.0, Navigation.distanceMetres(LatLon(0.0, 0.0), LatLon(1.0, 0.0)), 300.0)
  }

  @Test
  fun bearingsPointTheCardinalWays() {
    val o = LatLon(0.0, 0.0)
    assertEquals(0.0, Navigation.bearingDegrees(o, LatLon(1.0, 0.0)), 0.5)
    assertEquals(90.0, Navigation.bearingDegrees(o, LatLon(0.0, 1.0)), 0.5)
    assertEquals(180.0, Navigation.bearingDegrees(o, LatLon(-1.0, 0.0)), 0.5)
    assertEquals(270.0, Navigation.bearingDegrees(o, LatLon(0.0, -1.0)), 0.5)
  }

  @Test
  fun turnsTakeTheShortWay() {
    assertEquals(20.0, Navigation.signedTurn(350.0, 10.0), 1e-9)
    assertEquals(-20.0, Navigation.signedTurn(10.0, 350.0), 1e-9)
  }

  @Test
  fun aPointIsItsOwnTarget() {
    val t = Navigation.target(geo("""{"type":"Point","coordinates":[2,1]}"""), LatLon(0.0, 0.0))
    assertEquals(LatLon(1.0, 2.0), t)
  }

  @Test
  fun aLineIsApproachedAtItsNearestSpot() {
    val t = Navigation.target(geo("""{"type":"LineString","coordinates":[[0,0],[0,2]]}"""), LatLon(1.0, 0.5))!!
    assertEquals(0.0, t.lon, 1e-6)
    assertEquals(1.0, t.lat, 1e-3)
  }

  @Test
  fun insideAPolygonYouHaveArrivedOutsideYouHeadForTheEdge() {
    val poly = geo("""{"type":"Polygon","coordinates":[[[0,0],[2,0],[2,2],[0,2],[0,0]]]}""")
    assertEquals(LatLon(1.0, 1.0), Navigation.target(poly, LatLon(1.0, 1.0)))
    assertEquals(2.0, Navigation.target(poly, LatLon(1.0, 5.0))!!.lon, 1e-6)
  }

  @Test
  fun noGeometryNoTarget() {
    assertNull(Navigation.target(null, LatLon(0.0, 0.0)))
    assertNull(Navigation.target(geo("""{"type":"Polygon","coordinates":[]}"""), LatLon(0.0, 0.0)))
  }

  @Test
  fun arrivalFollowsAccuracyBetweenThreeAndTenMetres() {
    assertEquals(3.0, Navigation.arrivalRadiusMetres(1.0), 0.0)
    assertEquals(6.0, Navigation.arrivalRadiusMetres(6.0), 0.0)
    assertEquals(10.0, Navigation.arrivalRadiusMetres(50.0), 0.0)
    assertEquals(3.0, Navigation.arrivalRadiusMetres(null), 0.0)
  }

  @Test
  fun courseWinsWhileMovingAndCompassWhileStill() {
    val moving = Navigation.chooseHeading(1.5, 90.0, 10.0)
    assertEquals(Navigation.HeadingSource.Course, moving.source)
    assertEquals(90.0, moving.degrees!!, 0.0)
    assertEquals(Navigation.HeadingSource.Compass, Navigation.chooseHeading(0.0, 90.0, 10.0).source)
    assertEquals(Navigation.HeadingSource.None, Navigation.chooseHeading(null, null, null).source)
  }

  @Test
  fun aSwingingCompassIsFlaggedOnlyWithAFullWindow() {
    val wild = List(20) { if (it % 2 == 0) 0.0 else 120.0 }
    assertTrue(Navigation.compassUnsteady(wild))
    assertFalse(Navigation.compassUnsteady(wild.take(10)))
    assertFalse(Navigation.compassUnsteady(List(20) { 90.0 + it * 0.5 }))
    assertNotNull(wild)
  }
}
