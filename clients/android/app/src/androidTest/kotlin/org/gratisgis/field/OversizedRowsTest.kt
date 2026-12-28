// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.core.database.FeatureEntity
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.engine.OversizedInline
import org.gratisgis.field.feature.sync.OversizedRows
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** A downloaded record already on the phone that is over the 2 MB row window is made readable at launch. */
@RunWith(AndroidJUnit4::class)
class OversizedRowsTest {
  private lateinit var db: FieldDatabase

  @Before
  fun open() {
    db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext<Context>(), FieldDatabase::class.java).build()
  }

  @After
  fun close() = db.close()

  private fun row(id: String, pictureChars: Int, pictures: Int): FeatureEntity {
    val feature = buildJsonObject {
      put("type", "Feature")
      put("id", id)
      put("properties", buildJsonObject {
        put("name", "Pool $id")
        for (i in 0 until pictures) put("s$i", "data:image/png;base64," + "A".repeat(pictureChars))
      })
    }
    return FeatureEntity("c1", "dl1", "points", id, feature.toString(), "2026-12-26T00:00:00Z")
  }

  @Test
  fun aRowOverTheWindowIsReadInPiecesAndWrittenBackWithTheStandInAndOthersAreLeftAlone() = runBlocking {
    // Three pictures of 900,000 characters: a 2.7 MB row that cannot be read whole.
    db.features().insertAll(listOf(row("big", 900_000, 3), row("small", 1_000, 1)))
    val first = OversizedRows.repair(db)
    assertEquals(1, first.repaired)
    assertTrue(first.complete)
    val big = Json.parseToJsonElement(db.features().get("c1", "dl1", "points", "big")!!.featureJson).let { it as JsonObject }
    val props = big["properties"] as JsonObject
    assertEquals("Pool big", (props["name"] as kotlinx.serialization.json.JsonPrimitive).content)
    for (i in 0 until 3) assertTrue(OversizedInline.isMarker(props["s$i"]))
    // The small record was never touched.
    assertTrue(db.features().get("c1", "dl1", "points", "small")!!.featureJson.contains("A".repeat(1_000)))
    // Running again finds nothing to do.
    assertEquals(0, OversizedRows.repair(db).repaired)
  }

  @Test
  fun aKeptEditWhoseBaseAndAnswersHoldBigWebPicturesIsMadeReadable() = runBlocking {
    val big = "data:image/png;base64," + "A".repeat(900_000)
    val base = buildJsonObject { put("name", "Pool"); put("s", big); put("t", big) }
    val answers = buildJsonObject { put("name", "Pool edited"); put("s", big); put("t", big) }
    val edit = buildJsonObject { put("answers", answers) }.toString()
    val draft = buildJsonObject {
      put("edit", edit)
      put("base", "obs-1")
      put("properties", base)
    }.toString()
    db.forms().upsert(org.gratisgis.field.core.database.FormEntity("editdraft/u1/c1/g1", draft, null, "2026-12-26T00:00:00Z"))
    val result = OversizedRows.repair(db)
    assertEquals(1, result.repaired)
    val read = db.forms().get("editdraft/u1/c1/g1")!!.schemaJson
    assertTrue("readable whole now", read.length < 10_000)
    val obj = Json.parseToJsonElement(read) as JsonObject
    assertTrue(OversizedInline.isMarker((obj["properties"] as JsonObject)["s"]))
    val keptAnswers = (Json.parseToJsonElement((obj["edit"] as kotlinx.serialization.json.JsonPrimitive).content) as JsonObject)["answers"] as JsonObject
    assertEquals("Pool edited", (keptAnswers["name"] as kotlinx.serialization.json.JsonPrimitive).content)
    assertTrue(OversizedInline.isMarker(keptAnswers["t"]))
  }
}
