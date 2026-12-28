// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.AccessCheck
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.core.testing.FixtureTokens
import org.gratisgis.field.feature.sync.OfflineDownloader
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException
import java.time.Instant
import java.util.UUID

/**
 * The check of a downloaded layer when what the person may read of it changed, run by the real downloader. A change read
 * only reports changed rows, so a row that left the person's reach never arrives as a delete: the server's access
 * fingerprint says the layer must be read whole. Rows go only when that whole read has finished, a read that is cut off
 * resumes where it stopped, and a delete made while the check ran is replayed after it. A record not yet sent is never touched.
 */
@RunWith(AndroidJUnit4::class)
class AccessCheckDownloadTest {

  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val ids = FixturePortal.Ids
  private val portal get() = FixtureSession.portal
  private val scope get() = AccountScope(FixtureTokens.SUBJECT, AccountScope.portalKey("${portal.baseUrl}/api"))

  private fun feature(id: String) =
    """{"type":"Feature","id":"$id","geometry":{"type":"Point","coordinates":[-122.4,37.77]},"properties":{"_global_id":"$id","name":"$id"}}"""

  private fun page(vararg featureIds: String, next: String? = null) =
    """{"type":"FeatureCollection","asOf":"2026-12-28T00:00:00Z","features":[${featureIds.joinToString(",") { feature(it) }}]""" +
      (if (next != null) ""","nextCursor":"$next"""" else "") + "}"

  private fun delta(version: Long, fingerprint: String, access: Boolean, changes: String = "[]") =
    """{"syncVersion":$version,"since":0,"changes":$changes,"truncated":false""" +
      (if (access) ""","accessFingerprint":"$fingerprint"""" else "") + "}"

  private fun deleteOf(id: String, version: Long) =
    """[{"observationId":"o$version","entity":"$id","kind":"delete","syncVersion":$version}]"""

  @Volatile private var fingerprint = "A"
  @Volatile private var serverVersion = 7L
  @Volatile private var deleted = false
  /** A portal older than 2.7.0: it ignores the request for the access fingerprint. */
  @Volatile private var noAnswer = false

  @Before
  fun downloadOnce() {
    FixtureSession.install(signedIn = true)
    fingerprint = "A"
    serverVersion = 7L
    deleted = false
    noAnswer = false
    portal.deltaOverride = { key, since, access ->
      if (key != "points") null
      else delta(
        serverVersion, fingerprint, access && !noAnswer,
        // The delete of f2 is version 9: a read from before it (since 7 or 8) carries it, from 9 on does not.
        if (deleted && since < 9) deleteOf("f2", 9) else "[]",
      )
    }
    portal.geojsonOverride = { key, cursor -> if (key == "points" && cursor == null) page("f1", "f2", "f3") else null }
    refresh()
    assertEquals(setOf("f1", "f2", "f3"), pointIds())
    assertEquals("A", pointsLayer().syncClipFingerprint)
    runBlocking(Dispatchers.IO) { app.db.queue().upsert(unsent()) }
  }

  private fun pointsLayer() = runBlocking(Dispatchers.IO) {
    app.db.layers().forCollection(ids.COLLECTION).first { it.layerKey == "points" }
  }

  private fun pointIds(): Set<String> = runBlocking(Dispatchers.IO) {
    listOf("f1", "f2", "f3").filter { app.db.features().get(ids.COLLECTION, ids.DATA_LAYER, "points", it) != null }.toSet()
  }

  private fun checkRows() = runBlocking(Dispatchers.IO) { app.db.forms().countWithPrefix(AccessCheck.prefix(ids.COLLECTION)) }
  private fun queued() = runBlocking(Dispatchers.IO) { app.db.queue().forCollection(ids.COLLECTION) }

  private fun unsent() = QueueEntity(
    id = UUID.randomUUID().toString(),
    collectionId = ids.COLLECTION,
    op = "insert",
    dataLayerId = ids.DATA_LAYER,
    layerKey = "points",
    globalId = UUID.randomUUID().toString(),
    geometryJson = """{"type":"Point","coordinates":[-122.4,37.77]}""",
    propertiesJson = "{}",
    queuedAt = Instant.now().toString(),
    schemaHash = "fixture",
    syncStatus = "pending",
    failureJson = null,
    lastAttemptAt = null,
    retryCount = null,
    ownerUserId = FixtureTokens.SUBJECT,
    portal = scope.portal,
  )

  /** One whole refresh, as the Download button runs it; the run's shortfalls come back instead of being thrown. */
  private fun refresh(): List<String> = runBlocking(Dispatchers.IO) {
    val client = app.portal ?: app.connect(app.discover(portal.baseUrl))
    val item = client.getItem(ids.COLLECTION)
    var shortfalls = emptyList<String>()
    OfflineDownloader(client, app.db, app.engine.await(), app.packageDir, app.pictures.keeper)
      .download(item, scope, { shortfalls = it.shortfalls })
    shortfalls
  }

  @Test
  fun aRowThatLeftThePersonsReachIsRemovedOnceTheWholeReadIsDoneAndAnUnsentRecordStays() {
    fingerprint = "B"
    portal.geojsonOverride = { key, cursor -> if (key == "points" && cursor == null) page("f1") else null }
    refresh()
    assertEquals("only what the whole read returned is left", setOf("f1"), pointIds())
    assertEquals("the new fingerprint is kept", "B", pointsLayer().syncClipFingerprint)
    assertEquals("the check is finished, nothing left to resume", 0, checkRows())
    assertEquals("the unsent record is untouched", 1, queued().size)
    assertEquals("pending", queued().single().syncStatus)
  }

  @Test
  fun aReadThatIsCutOffRemovesNothingAndResumesAtTheNextPage() {
    fingerprint = "B"
    var cut = true
    portal.geojsonOverride = { key, cursor ->
      when {
        key != "points" -> null
        cursor == null -> page("f1", next = "p2")
        cut -> throw IOException("the connection dropped")
        else -> page("f3")
      }
    }
    val shortfalls = refresh()
    assertTrue("the cut-off is reported", shortfalls.isNotEmpty())
    assertEquals("nothing is removed while the read is unfinished", setOf("f1", "f2", "f3"), pointIds())
    assertEquals("the old fingerprint stays until the check is done", "A", pointsLayer().syncClipFingerprint)
    assertEquals("where it got to is kept", 1, checkRows())
    assertEquals(1, queued().size)

    cut = false
    val before = portal.requestsTo("/geojson").size
    refresh()
    val resumed = portal.requestsTo("/geojson").drop(before).filter { "points" in it.path }
    assertTrue("the resumed read asks for the next page, not the first", resumed.all { "cursor=p2" in it.query })
    assertEquals("only what was returned across both pages is left", setOf("f1", "f3"), pointIds())
    assertEquals("B", pointsLayer().syncClipFingerprint)
    assertEquals(0, checkRows())
    assertEquals(1, queued().size)
  }

  @Test
  fun aDeleteMadeWhileTheCheckRanIsReplayedAfterItCompletes() {
    fingerprint = "B"
    serverVersion = 8L
    var cut = true
    // The read is pinned to its start: it still returns f2 on its second page even after f2 is deleted on the server.
    portal.geojsonOverride = { key, cursor ->
      when {
        key != "points" -> null
        cursor == null -> page("f1", next = "p2")
        cut -> throw IOException("the connection dropped")
        else -> page("f2", "f3")
      }
    }
    refresh()
    assertEquals(setOf("f1", "f2", "f3"), pointIds())

    // The delete lands (version 9) between the two runs; the second run applies it, then finishes the old read.
    serverVersion = 9L
    deleted = true
    cut = false
    refresh()
    assertTrue("the older read brought f2 back", "f2" in pointIds())
    assertEquals("the cursor is back at where the check began, so the delete is read again", 8L, pointsLayer().syncVersion)
    assertEquals("B", pointsLayer().syncClipFingerprint)

    refresh()
    assertEquals("the next refresh replays the delete", setOf("f1", "f3"), pointIds())
    assertEquals(9L, pointsLayer().syncVersion)
    assertNull(runBlocking(Dispatchers.IO) { app.db.features().get(ids.COLLECTION, ids.DATA_LAYER, "points", "f2") })
    assertEquals(1, queued().size)
  }

  @Test
  fun aPortalThatSendsNoAccessAnswerReadsNothingWholeAndRemovesNothing() {
    // Start again as against a portal older than 2.7.0: no fingerprint on any read.
    FixtureSession.install(signedIn = true)
    noAnswer = true
    portal.deltaOverride = { key, since, access ->
      if (key != "points") null
      else delta(serverVersion, fingerprint, access && !noAnswer, if (deleted && since < 9) deleteOf("f2", 9) else "[]")
    }
    portal.geojsonOverride = { key, cursor -> if (key == "points" && cursor == null) page("f1", "f2", "f3") else null }
    refresh()
    assertEquals(setOf("f1", "f2", "f3"), pointIds())

    // A whole read would return only f1 and remove the others; with no answer it must not happen.
    portal.geojsonOverride = { key, _ -> if (key == "points") page("f1") else null }
    serverVersion = 8L
    val before = portal.requestsTo("/geojson").size
    refresh()
    assertTrue("no whole read of the layer", portal.requestsTo("/geojson").drop(before).none { "points" in it.path })
    assertEquals(setOf("f1", "f2", "f3"), pointIds())
    assertEquals("the cursor moved on", 8L, pointsLayer().syncVersion)
  }
}
