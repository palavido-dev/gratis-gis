// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FeatureEntity
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.feature.capture.PickSource
import org.gratisgis.field.feature.map.MapRepository
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** The pick list's search index follows writes to its own layer only, and ends complete when writes keep coming. */
@RunWith(AndroidJUnit4::class)
class PickIndexReuseTest {
  private lateinit var db: FieldDatabase
  private lateinit var maps: MapRepository

  @Before
  fun open() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    db = Room.inMemoryDatabaseBuilder(context, FieldDatabase::class.java).build()
    maps = MapRepository(db, context.cacheDir, { AccountScope("u1", "https://p.example/api") }, { null })
    PickSource.forgetIndexes()
    runBlocking {
      db.layers().upsertAll(
        listOf(
          LayerEntity("c1", "dl1", "points", "Points", "Point", """[{"name":"name","type":"string"}]""", "h", "all", false, null),
          LayerEntity("c1", "dl2", "other", "Other", "Point", """[{"name":"name","type":"string"}]""", "h", "all", false, null),
        ),
      )
    }
  }

  @After
  fun close() {
    PickSource.forgetIndexes()
    db.close()
  }

  private fun row(layer: String, i: Int) =
    FeatureEntity("c1", if (layer == "points") "dl1" else "dl2", layer, "id-%05d".format(i), """{"type":"Feature","geometry":null,"properties":{"name":"Site $i"}}""", "2026-12-05T04:30:00Z")

  private suspend fun names(itemId: String, key: String): List<String> =
    (PickSource.search(maps, "c1", itemId, key, "", null, false) as PickSource.Search.Found).items.map { it.name }

  @Test
  fun aWriteToAnotherLayerReusesTheIndex() = runBlocking {
    db.features().insertAll((0 until 5).map { row("points", it) })
    assertEquals(5, names("dl1", "points").size)
    // A write on another layer: this layer's rows are changed behind the index's back, and the list still shows the build
    // it made, which shows the build was reused rather than redone.
    val count = maps.featureWrites("c1", "dl1", "points")
    db.openHelper.writableDatabase.execSQL("UPDATE feature SET featureJson = replace(featureJson, 'Site', 'Plot') WHERE layerKey = 'points'")
    db.openHelper.writableDatabase.execSQL("UPDATE feature_writes SET n = $count WHERE layerKey = 'points'")
    db.features().insertAll(listOf(row("other", 1)))
    assertEquals(true, names("dl1", "points").all { it.startsWith("Site") })
  }

  @Test
  fun writesThatKeepComingDuringABuildStillEndWithACompleteList() = runBlocking {
    db.features().insertAll((0 until 2000).map { row("points", it) })
    val search = async(Dispatchers.Default) { names("dl1", "points") }
    launch(Dispatchers.Default) {
      for (i in 2000 until 2040) {
        db.features().insertAll(listOf(row("points", i)))
        kotlinx.coroutines.yield()
      }
    }.join()
    search.await()
    // One refresh after the build finished: the list now holds every row (the list shows the first 50, so ask for the last).
    val last = (PickSource.search(maps, "c1", "dl1", "points", "Site 2039", null, false) as PickSource.Search.Found).items.map { it.name }
    assertEquals(listOf("Site 2039"), last)
  }
}
