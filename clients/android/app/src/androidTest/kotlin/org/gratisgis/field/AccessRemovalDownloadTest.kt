// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.core.testing.FixtureTokens
import org.gratisgis.field.feature.sync.OfflineDownloader
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.UUID

/**
 * The real downloader against the fixture portal. A refresh of a downloaded collection reads each layer from its
 * change cursor; what the portal answers there decides whether the layer's rows stay on the phone. Only the portal's
 * own refusal code ("layer_not_readable") removes them: a proxy's error page, a server error or a dropped connection
 * keeps them. A record not yet sent is never touched by any of it.
 */
@RunWith(AndroidJUnit4::class)
class AccessRemovalDownloadTest {

  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val ids = FixturePortal.Ids
  private val scope get() = AccountScope(FixtureTokens.SUBJECT, AccountScope.portalKey("${FixtureSession.portal.baseUrl}/api"))

  @Before
  fun downloadOnce() {
    FixtureSession.install(signedIn = true)
    refresh()
    assertTrue("the first download put rows on the device", rows() > 0)
    assertNotNull("and a change cursor on the layers, so the next refresh reads changes", cursors().firstOrNull())
    runBlocking(Dispatchers.IO) { app.db.queue().upsert(unsent()) }
  }

  private fun rows() = runBlocking(Dispatchers.IO) { app.db.features().countForCollection(ids.COLLECTION) }
  private fun cursors() = runBlocking(Dispatchers.IO) { app.db.layers().forCollection(ids.COLLECTION).mapNotNull { it.syncVersion } }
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

  /** One whole refresh, as the Download button runs it; shortfalls are returned, not thrown. */
  private fun refresh(): List<String> = runBlocking(Dispatchers.IO) {
    val client = app.portal ?: app.connect(app.discover(FixtureSession.portal.baseUrl))
    val item = client.getItem(ids.COLLECTION)
    var shortfalls = emptyList<String>()
    OfflineDownloader(client, app.db, app.engine.await(), app.packageDir, app.pictures.keeper)
      .download(item, scope, { shortfalls = it.shortfalls })
    shortfalls
  }

  @Test
  fun aRefusalWithThePortalsCodeRemovesTheLayersRowsAndLeavesUnsentRecords() {
    val before = rows()
    FixtureSession.portal.failNext("/delta", 403, times = 99, code = "layer_not_readable")
    val shortfalls = refresh()
    assertTrue("the layers that were refused lost their rows (had $before)", rows() < before)
    assertTrue("and it says so", shortfalls.any { "no longer available" in it })
    assertEquals("the unsent record is untouched", 1, queued().size)
    assertEquals("pending", queued().single().syncStatus)
  }

  @Test
  fun aProxysForbiddenPageWithNoCodeKeepsTheRows() {
    val before = rows()
    FixtureSession.portal.failNext("/delta", 403, times = 99, html = true)
    refresh()
    assertEquals("a 403 that is not the portal's own answer removes nothing", before, rows())
    assertEquals(1, queued().size)
  }

  @Test
  fun aForbiddenWithAnotherCodeKeepsTheRows() {
    val before = rows()
    FixtureSession.portal.failNext("/delta", 403, times = 99, code = "org_suspended")
    refresh()
    assertEquals(before, rows())
    assertEquals(1, queued().size)
  }

  @Test
  fun aServerErrorOrADroppedConnectionKeepsTheRowsAndTheCursors() {
    val before = rows()
    val cursorsBefore = cursors()
    FixtureSession.portal.failNext("/delta", 500, times = 99)
    refresh()
    FixtureSession.portal.networkDown = true
    runCatching { refresh() }
    FixtureSession.portal.networkDown = false
    assertEquals(before, rows())
    assertEquals("the cursors stay, so the next refresh still reads only changes", cursorsBefore, cursors())
    assertEquals(1, queued().size)
  }

  @Test
  fun aLayerNotFoundCodeRemovesRowsButAPlainNotFoundDoesNot() {
    val before = rows()
    FixtureSession.portal.failNext("/delta", 404, times = 99)
    refresh()
    assertEquals("a 404 with no code is not 'layer gone'", before, rows())
    FixtureSession.portal.reset()
    FixtureSession.portal.failNext("/delta", 404, times = 99, code = "layer_not_found")
    refresh()
    assertTrue(rows() < before)
    assertEquals(1, queued().size)
  }
}
