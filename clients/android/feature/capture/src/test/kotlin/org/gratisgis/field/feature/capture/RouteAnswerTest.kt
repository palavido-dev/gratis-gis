// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.feature.map.LatLon
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RouteAnswerTest {
  private val a = LatLon(35.0, -80.0)
  private val b = LatLon(35.01, -80.0)
  private val c = LatLon(35.02, -80.0)

  @Test
  fun anAnswerHoldsOnlyTheStopsAndTheModeNothingThePortalOwns() {
    val made = RouteAnswer.toAnswer(listOf(a, b), "bicycle")
    assertEquals(setOf("waypoints", "profile"), made.keys)
    assertEquals(JsonPrimitive("bicycle"), made["profile"])
    val read = RouteAnswer.read(made)!!
    assertEquals(listOf(a, b), read.stops)
    assertEquals("bicycle", read.profile)
    assertNull(read.state)
  }

  @Test
  fun readsWhatThePortalStoredAndOlderModeNames() {
    val stored = Json.parseToJsonElement(
      """{"waypoints":[[-80,35],[-80,35.01]],"profile":"walking","routeState":"engine","distanceMeters":4200,"durationSec":720,
        "geometry":{"type":"LineString","coordinates":[[-80,35],[-80,35.005],[-80,35.01]]}}""",
    )
    val r = RouteAnswer.read(stored)!!
    assertEquals("pedestrian", r.profile)
    assertEquals(RouteAnswer.LineState.Engine, r.state)
    assertEquals(RouteAnswer.Road(4200.0, 720.0), r.road)
    assertEquals(3, r.line!!.size)
  }

  @Test
  fun aPendingOrStraightRouteHasNoRoadFigures() {
    val pending = Json.parseToJsonElement("""{"waypoints":[[-80,35],[-80,35.01]],"profile":"auto","routeState":"pending"}""")
    assertEquals(RouteAnswer.LineState.Pending, RouteAnswer.read(pending)!!.state)
    assertNull(RouteAnswer.read(pending)!!.road)
    val straight = Json.parseToJsonElement("""{"waypoints":[[-80,35],[-80,35.01]],"profile":"auto","routeState":"straight","distanceMeters":10,"durationSec":5}""")
    assertNull(RouteAnswer.read(straight)!!.road)
  }

  @Test
  fun anAnswerWithNoUsableStopsReadsAsNothing() {
    assertNull(RouteAnswer.read(null))
    assertNull(RouteAnswer.read(JsonPrimitive("x")))
    assertNull(RouteAnswer.read(Json.parseToJsonElement("""{"waypoints":[]}""")))
    assertNull(RouteAnswer.read(Json.parseToJsonElement("""{"waypoints":[[-80,95]]}""")))
    assertNull(RouteAnswer.read(Json.parseToJsonElement("""{"waypoints":[["x",1]]}""")))
  }

  @Test
  fun limitsStayInsideThePortalsAndProblemsAreNamed() {
    assertEquals(10, RouteAnswer.maxFor(null))
    assertEquals(10, RouteAnswer.maxFor(50))
    assertEquals(4, RouteAnswer.maxFor(4))
    assertEquals(2, RouteAnswer.minFor(null, 10))
    assertEquals(3, RouteAnswer.minFor(3, 4))
    assertEquals(RouteAnswer.Problem.TooFew, RouteAnswer.problem(listOf(a), 2, 10))
    assertEquals(RouteAnswer.Problem.TooMany, RouteAnswer.problem(listOf(a, b, c), 2, 2))
    assertEquals(RouteAnswer.Problem.SamePlace, RouteAnswer.problem(listOf(a, a), 2, 10))
    assertNull(RouteAnswer.problem(listOf(a, b, c), 2, 10))
  }

  @Test
  fun modesOfferedFollowTheQuestion() {
    assertEquals(RouteAnswer.PROFILES, RouteAnswer.offered(emptyList()))
    assertEquals(listOf("pedestrian", "auto"), RouteAnswer.offered(listOf("walking", "auto", "pedestrian", "nope")))
    assertEquals("pedestrian", RouteAnswer.startProfile("walking", listOf("pedestrian", "auto")))
    assertEquals("pedestrian", RouteAnswer.startProfile("bicycle", listOf("pedestrian", "auto")))
  }

  @Test
  fun sameAsIgnoresTheLineAndMovingKeepsTheOthersInOrder() {
    val stored = RouteAnswer.read(RouteAnswer.toAnswer(listOf(a, b), "auto"))
    assertTrue(RouteAnswer.sameAs(stored, listOf(a, b), "auto"))
    assertTrue(!RouteAnswer.sameAs(stored, listOf(a, b), "bicycle"))
    assertTrue(!RouteAnswer.sameAs(stored, listOf(b, a), "auto"))
    assertEquals(listOf(b, c, a), RouteAnswer.move(listOf(a, b, c), 0, 2))
    assertEquals(listOf(a, b, c), RouteAnswer.move(listOf(a, b, c), 1, 1))
  }

  @Test
  fun timeRoundsToWholeMinutesWithAtLeastOne() {
    assertEquals(0 to 1, RouteAnswer.time(10.0))
    assertEquals(0 to 12, RouteAnswer.time(720.0))
    assertEquals(1 to 5, RouteAnswer.time(3900.0))
  }
}
