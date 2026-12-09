// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.testing

import io.ktor.http.Url
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.network.FeatureInsert
import org.gratisgis.field.core.network.InsertFeaturesRequest
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalError
import org.gratisgis.field.core.network.TokenProvider
import org.gratisgis.field.feature.auth.AuthSession
import org.gratisgis.field.feature.auth.InMemoryTokenStore
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException

/**
 * Proves the fixture decodes through the app's real network models, so
 * a drifted fixture fails here (the fast job) and not on an emulator.
 */
class FixturePortalTest {

  private val portal = FixturePortal()

  private val fixedToken = object : TokenProvider {
    override suspend fun accessToken(): String? = "fixture-token"
    override suspend fun refreshAccessToken(): String? = null
  }

  private fun client() = PortalClient("${portal.baseUrl}/api", fixedToken, portal.engine())

  @Test
  fun discoveryReturnsTheFixturePortal() = runTest {
    val info = PortalClient.discover(portal.baseUrl, portal.engine())
    assertEquals("Fixture Portal", info.name)
    assertEquals("${portal.baseUrl}/api", info.api.baseUrl)
    assertEquals(portal.issuer, info.auth.issuer)
  }

  @Test
  fun listsOneCollectionWithItsMapAndBinding() = runTest {
    client().use { c ->
      val rows = c.listCollections()
      assertEquals(1, rows.size)
      assertEquals(portal.collectionTitle, rows[0].title)
      val data = rows[0].data!!
      assertEquals(FixturePortal.Ids.MAP, data["mapId"]!!.jsonPrimitive.content)
      assertEquals(
        FixturePortal.Ids.FORM,
        data["formBindings"]!!.jsonObject["points"]!!.jsonObject["formItemId"]!!.jsonPrimitive.content,
      )
    }
  }

  @Test
  fun mapDataLayerAndFormHaveTheShapesTheDownloaderReads() = runTest {
    client().use { c ->
      val map = c.getItem(FixturePortal.Ids.MAP).data!!
      assertEquals(3, map["layers"]!!.jsonArray.size)

      val layer = c.getItem(FixturePortal.Ids.DATA_LAYER).data!!
      assertEquals(3, layer["version"]!!.jsonPrimitive.content.toInt())
      val kinds = layer["layers"]!!.jsonArray.map { it.jsonObject["geometryType"]!!.jsonPrimitive.content }
      assertEquals(listOf("point", "line", "polygon"), kinds)

      val form = c.getItem(FixturePortal.Ids.FORM).data!!
      val types = form["questions"]!!.jsonArray.map { it.jsonObject["type"]!!.jsonPrimitive.content }
      assertEquals(listOf("text", "integer", "select-one", "date", "photo"), types)
    }
  }

  @Test
  fun everyLayerServesOneFeatureAndADeltaCursor() = runTest {
    client().use { c ->
      for (key in FixturePortal.Ids.LAYER_KEYS) {
        val text = c.getLayerGeoJson(FixturePortal.Ids.DATA_LAYER, key, limit = 5000)
        val features = kotlinx.serialization.json.Json.parseToJsonElement(text).jsonObject["features"]!!.jsonArray
        assertEquals(key, 1, features.size)
        val delta = c.getLayerDelta(FixturePortal.Ids.DATA_LAYER, key, since = 0, limit = 1)
        assertEquals(7L, delta.syncVersion)
      }
    }
  }

  @Test
  fun offlineAreaDownloadsTheBasemapPackage() = runTest {
    client().use { c ->
      val areas = c.listOfflineAreas(FixturePortal.Ids.COLLECTION).areas
      val current = areas.single().current!!
      assertEquals("ready", current.status)
      val out = ByteArrayOutputStream()
      c.downloadOfflinePackage(FixturePortal.Ids.COLLECTION, current.id, out)
      assertArrayEquals(portal.basemapBytes(), out.toByteArray())
      assertEquals("PMTiles", out.toByteArray().copyOfRange(0, 7).toString(Charsets.US_ASCII))
    }
  }

  @Test
  fun insertEchoesTheClientGlobalIds() = runTest {
    client().use { c ->
      val body = InsertFeaturesRequest(listOf(FeatureInsert("g-1", JsonNull, buildJsonObject {})))
      val r = c.insertFeatures(FixturePortal.Ids.DATA_LAYER, "points", body)
      assertEquals(listOf("g-1"), r.globalIds)
      assertEquals("Bearer fixture-token", portal.requestsTo("/features").single().authorization)
    }
  }

  @Test
  fun signInCompletesAgainstTheFixtureTokenEndpoint() = runTest {
    val store = InMemoryTokenStore()
    val session = AuthSession(store, engine = portal.engine())
    val url = session.beginSignIn(session.discover(portal.issuer))
    val state = url.parameters["state"]!!
    val tokens = session.completeSignIn(Url("gratisgis://auth-callback?code=abc&state=$state"))
    assertEquals(FixtureTokens.SUBJECT, tokens.subject)
    assertEquals(FixtureTokens.USERNAME, tokens.username)
    assertTrue(session.isSignedIn)
  }

  @Test
  fun failNextRefusesOnceThenRecovers() = runTest {
    portal.failNext("/items", status = 503)
    client().use { c ->
      try {
        c.listCollections()
        fail("expected a refusal")
      } catch (e: PortalError) {
        assertEquals(503, e.status)
      }
      assertEquals(1, c.listCollections().size)
    }
  }

  @Test
  fun networkDownLooksLikeADeadConnection() = runTest {
    portal.networkDown = true
    client().use { c ->
      try {
        c.listCollections()
        fail("expected an IOException")
      } catch (e: IOException) {
        assertTrue(e.message!!.contains("fixture network"))
      }
    }
  }

  @Test
  fun unknownRoutesAre404() = runTest {
    client().use { c ->
      try {
        c.getItem("nope")
        fail("expected not found")
      } catch (e: PortalError.NotFound) {
        assertEquals(404, e.status)
      }
    }
  }

  @Test
  fun aPatchAnswersTheNewHeadAndAQueuedConflictAnswers409WithCurrent() = runTest {
    portal.conflictNext("g1", """{"type":"Feature","properties":{"name":"Theirs"}}""")
    client().use { c ->
      try {
        c.patchFeature(FixturePortal.Ids.DATA_LAYER, "points", "g1", buildJsonObject {}, null, baseObservationId = "o1", checkOnly = true)
        fail("expected a conflict")
      } catch (e: PortalError.Conflict) {
        assertEquals("feature-conflict", e.code)
        assertEquals("Theirs", e.current!!.jsonObject["properties"]!!.jsonObject["name"]!!.jsonPrimitive.content)
      }
      // The conflict was for one request; the next goes through and names the head.
      val written = c.patchFeature(FixturePortal.Ids.DATA_LAYER, "points", "g1", buildJsonObject {}, null)
      assertEquals("obs-after-g1", written!!["properties"]!!.jsonObject["_observation_id"]!!.jsonPrimitive.content)
    }
  }

  @Test
  fun theEntityLookupReturnsTheLiveFeatureOrNone() = runTest {
    client().use { c ->
      assertTrue(c.getFeaturesByEntity(FixturePortal.Ids.DATA_LAYER, "points", "g2").contains("\"features\":[]"))
      portal.setLiveFeature("g2", """{"type":"Feature","properties":{"_observation_id":"obs-2"}}""")
      assertTrue(c.getFeaturesByEntity(FixturePortal.Ids.DATA_LAYER, "points", "g2").contains("obs-2"))
    }
  }
}
