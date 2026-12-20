// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.engine

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

/** The network tracing host, against the real bundle in QuickJS on the desktop JVM. */
class NetworkEngineTest {

  private val bundlePath = System.getProperty("gratisgis.fieldEngine.bundle")
    ?: error("gratisgis.fieldEngine.bundle not set; run through Gradle")
  private val expectedSha = System.getProperty("gratisgis.fieldEngine.sha256")!!

  private suspend fun load(): NetworkEngine =
    NetworkEngine.fromSource(File(bundlePath).readText(Charsets.UTF_8), expectedSha)

  private fun line(id: String, a: Pair<Double, Double>, b: Pair<Double, Double>): JsonElement = buildJsonObject {
    put("id", id)
    putJsonObject("geometry") {
      put("type", "LineString")
      put("coordinates", buildJsonArray {
        add(buildJsonArray { add(JsonPrimitive(a.first)); add(JsonPrimitive(a.second)) })
        add(buildJsonArray { add(JsonPrimitive(b.first)); add(JsonPrimitive(b.second)) })
      })
    }
    putJsonObject("properties") {}
  }

  private fun point(id: String, p: Pair<Double, Double>): JsonElement = buildJsonObject {
    put("id", id)
    putJsonObject("geometry") {
      put("type", "Point")
      put("coordinates", buildJsonArray {
        add(JsonPrimitive(p.first))
        add(JsonPrimitive(p.second))
      })
    }
    putJsonObject("properties") {}
  }

  private val water: JsonObject = buildJsonObject { put("kind", "water") }
  private val pipes = listOf(
    line("p1", -80.5 to 43.45, -80.499 to 43.45),
    line("p2", -80.499 to 43.45, -80.498 to 43.45),
    line("p3", -80.498 to 43.45, -80.497 to 43.45),
  )
  private val valves = listOf(point("v1", -80.4992 to 43.45), point("v2", -80.4978 to 43.45))

  private fun isolateAt(lon: Double, lat: Double): JsonObject = buildJsonObject {
    put("kind", "isolate")
    putJsonObject("at") {
      putJsonObject("point") {
        put("lon", lon)
        put("lat", lat)
      }
    }
  }

  @Test
  fun loadsInBatchesAndIsolatesBetweenTwoValves() = runTest {
    load().use { net ->
      net.load("n", water, pipes, valves, batchSize = 1)
      val out = net.trace("n", isolateAt(-80.4985, 43.45)).jsonObject
      assertEquals("true", out.getValue("ok").jsonPrimitive.content)
      val result = out.getValue("result").jsonObject
      val toClose = result.getValue("valvesToClose")
      assertTrue(toClose.toString().contains("v1"))
      assertTrue(toClose.toString().contains("v2"))
    }
  }

  @Test
  fun checksAndUnloads() = runTest {
    load().use { net ->
      net.load("n", water, pipes, valves)
      assertTrue(net.check("n").jsonObject.containsKey("summary"))
      net.unload("n")
      try {
        net.trace("n", isolateAt(-80.4985, 43.45))
        fail("expected NetworkEngineException")
      } catch (e: NetworkEngineException) {
        assertTrue(e.message!!.contains("network-not-loaded") || e.code == "threw")
      }
    }
  }

  @Test
  fun refusesANetworkOverTheCapBeforeSendingAnything() = runTest {
    load().use { net ->
      try {
        net.load("n", water, pipes, valves, maxFeatures = 4)
        fail("expected NetworkTooLargeException")
      } catch (e: NetworkTooLargeException) {
        assertEquals(5, e.features)
        assertEquals(4, e.limit)
      }
    }
  }
}
