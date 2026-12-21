// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkMapDataTest {

  private val header = """{"header":{"stamp":"s","config":{"kind":"water"}}}"""
  private val pipes = """{"layer":"pipes","features":[""" +
    """{"id":"p1","geometry":{"type":"LineString","coordinates":[[-80.5,43.4],[-80.4,43.5]]},"properties":{"name":"Main"}},""" +
    """{"id":"p2","geometry":{"type":"LineString","coordinates":[[-80.6,43.3],[-80.5,43.4]]}},""" +
    """{"id":"bad","geometry":{"type":"LineString","coordinates":[]}}]}"""
  private val valves = """{"layer":"valves","features":[""" +
    """{"id":"v1","geometry":{"type":"Point","coordinates":[-80.45,43.45]},"properties":{"NAME":"V-12"}},""" +
    """{"id":"v2","geometry":{"type":"Point","coordinates":[-80.55,43.35]},"properties":{"NAME":"  "}}]}"""
  private val end = """{"end":{"features":5}}"""

  @Test fun drawsPipesAndValvesWithOnlyTheirIds() {
    val g = NetworkGeometry.read(sequenceOf(header, pipes, valves, end), "NAME")
    val p = Json.parseToJsonElement(g.pipes).jsonObject["features"]!!.jsonArray
    assertEquals(2, p.size)
    assertEquals("""{"id":"p1"}""", p[0].jsonObject["properties"].toString())
    assertEquals(2, Json.parseToJsonElement(g.valves).jsonObject["features"]!!.jsonArray.size)
  }

  @Test fun boundsCoverEverythingDrawn() {
    val g = NetworkGeometry.read(sequenceOf(header, pipes, valves, end), null)
    val b = g.bounds
    assertNotNull(b)
    assertEquals(-80.6, b!![0], 1e-9)
    assertEquals(43.3, b[1], 1e-9)
    assertEquals(-80.4, b[2], 1e-9)
    assertEquals(43.5, b[3], 1e-9)
  }

  @Test fun valveNamesComeFromTheLabelFieldAndBlanksAreSkipped() {
    val g = NetworkGeometry.read(sequenceOf(header, pipes, valves, end), "NAME")
    assertEquals(mapOf("v1" to "V-12"), g.valveLabels)
  }

  @Test fun anEmptyNetworkHasNoBounds() {
    val g = NetworkGeometry.read(sequenceOf(header, end), null)
    assertNull(g.bounds)
    assertTrue(g.pipes.contains("\"features\":[]"))
  }

  @Test fun theRequestCarriesTheTapAndMode() {
    val r = traceRequest(TraceMode.ShutOff, 43.4, -80.5)
    assertEquals("isolate", r["kind"].toString().trim('"'))
    val pt = r["at"]!!.jsonObject["point"]!!.jsonObject
    assertEquals("-80.5", pt["lon"].toString())
    assertEquals("43.4", pt["lat"].toString())
  }

  @Test fun readsAnIsolationAnswer() {
    val answer = Json.parseToJsonElement(
      """{"ok":true,"result":{"kind":"isolate","pipeIds":["a","b","c"],"lengthMetres":251.6,
      "valvesToClose":[{"id":"v1","lon":-80.5,"lat":43.4},{"id":"v2","lon":-80.4,"lat":43.5}],
      "alreadyClosed":[],"widenedAcross":[{"id":"v3","lon":1,"lat":2}],"endOfLine":[{"id":"v4","lon":1,"lat":2}],
      "warnings":[{"kind":"ambiguousValve","valveId":"v1"},{"kind":"endOfLineGap","valveId":"v4","otherPipeId":"x","distance":3.5},{"kind":"other","valveId":"v9"}],
      "highlight":{"type":"FeatureCollection","features":[]}}}""",
    )
    val f = parseTrace(TraceMode.ShutOff, answer) as TraceOutcome.Found
    assertEquals(3, f.pipeCount)
    assertEquals(251.6, f.lengthMetres, 1e-9)
    assertEquals(listOf("v1", "v2"), f.toClose.map { it.id })
    assertEquals(listOf("v3"), f.widenedAcross.map { it.id })
    assertEquals(2, f.warnings.size)
    assertEquals(TraceWarning.EndOfLineGap("v4", 3.5), f.warnings[1])
    assertTrue(f.highlight.contains("FeatureCollection"))
  }

  @Test fun noPipeNearbyIsItsOwnOutcome() {
    assertEquals(TraceOutcome.NoPipe, parseTrace(TraceMode.Connected, Json.parseToJsonElement("""{"ok":false,"reason":"noPipeNearby"}""")))
    assertEquals(TraceOutcome.Failed, parseTrace(TraceMode.Upstream, Json.parseToJsonElement("""{"ok":false,"reason":"waterHasNoDirection"}""")))
    assertEquals(TraceOutcome.Failed, parseTrace(TraceMode.Upstream, Json.parseToJsonElement("[]")))
  }

  @Test fun closeValvesBecomePoints() {
    val j = Json.parseToJsonElement(closeJson(listOf(TraceValve("v1", -80.5, 43.4)))).jsonObject["features"]!!.jsonArray
    assertEquals(1, j.size)
    assertEquals("""[-80.5,43.4]""", j[0].jsonObject["geometry"]!!.jsonObject["coordinates"].toString())
  }

  @Test fun theTapReachIsSentOnlyWhenGiven() {
    assertEquals(null, traceRequest(TraceMode.Connected, 1.0, 2.0)["reach"])
    assertEquals("60.5", traceRequest(TraceMode.Connected, 1.0, 2.0, 60.5)["reach"].toString())
  }

  @Test fun stuckValvesAreSentOnlyWhenThereAreSome() {
    assertEquals(null, traceRequest(TraceMode.ShutOff, 1.0, 2.0)["brokenValves"])
    assertEquals("""["v1","v2"]""", traceRequest(TraceMode.ShutOff, 1.0, 2.0, null, listOf("v1", "v2"))["brokenValves"].toString())
  }

  private fun found(close: List<String>, widened: List<String> = emptyList(), end: List<String> = emptyList(), closed: List<String> = emptyList()): TraceOutcome.Found {
    fun v(ids: List<String>) = ids.map { TraceValve(it, 0.0, 0.0) }
    return TraceOutcome.Found(TraceMode.ShutOff, 0, 0.0, v(close), v(widened), v(closed), v(end), emptyList(), "{}")
  }

  @Test fun valveNumbersFollowListOrderAndKeepTheirNumberWhenOneIsMarkedStuck() {
    val first = nextValveNumbers(emptyMap(), found(listOf("a", "b", "c")))
    assertEquals(mapOf("a" to 1, "b" to 2, "c" to 3), first)
    // b will not turn: it moves to the widened list and two valves further out take its place.
    val second = nextValveNumbers(first, found(listOf("a", "c", "x", "y"), widened = listOf("b")))
    assertEquals(mapOf("a" to 1, "b" to 2, "c" to 3, "x" to 4, "y" to 5), second)
    assertEquals(mapOf("q" to 1), nextValveNumbers(emptyMap(), found(listOf("q"))))
  }

  @Test fun aWarningKeepsWhereItsValveIs() {
    val answer = Json.parseToJsonElement(
      """{"ok":true,"result":{"pipeIds":[],"lengthMetres":0,"valvesToClose":[],"alreadyClosed":[],"widenedAcross":[],"endOfLine":[],
      "warnings":[{"kind":"ambiguousValve","valveId":"v1","lon":-80.5,"lat":43.4}],"highlight":{}}}""",
    )
    val w = (parseTrace(TraceMode.ShutOff, answer) as TraceOutcome.Found).warnings.single()
    assertEquals(-80.5, w.lon!!, 1e-9)
    assertEquals(43.4, w.lat!!, 1e-9)
  }
}
