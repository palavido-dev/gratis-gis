// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.outbox

import org.gratisgis.field.core.database.QueueEntity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OutboxModelTest {

  private fun entity(
    id: String,
    status: String,
    op: String = "update",
    queuedAt: String = "2026-12-01T10:00:00Z",
    failure: String? = null,
    conflict: String? = null,
    props: String? = """{"name":"Oak","_observation_id":"o1"}""",
  ) = QueueEntity(
    id = id,
    collectionId = "dc-1",
    op = op,
    dataLayerId = "dl-1",
    layerKey = "points",
    globalId = "abcdef0123456789",
    geometryJson = null,
    propertiesJson = props,
    queuedAt = queuedAt,
    schemaHash = "h",
    syncStatus = status,
    failureJson = failure,
    lastAttemptAt = null,
    retryCount = null,
    ownerUserId = "u1",
    conflictCurrentJson = conflict,
  )

  @Test
  fun rowsWaitingForAParentAreFlagged() {
    val rows = OutboxModel.rows(
      listOf(entity("site", "failed", op = "insert"), entity("visit", "pending", op = "insert")),
      waitingForParent = setOf("visit"),
    )
    assertEquals(false, rows.first { it.id == "site" }.waitsForParent)
    assertEquals(true, rows.first { it.id == "visit" }.waitsForParent)
    assertEquals(false, OutboxModel.toRow(entity("x", "pending"))!!.waitsForParent)
  }

  @Test
  fun statusMapping() {
    assertEquals(OutboxStatus.Waiting, OutboxModel.statusOf(entity("a", "pending")))
    assertEquals(OutboxStatus.Sending, OutboxModel.statusOf(entity("a", "syncing")))
    assertEquals(OutboxStatus.Failed, OutboxModel.statusOf(entity("a", "failed")))
    assertEquals(OutboxStatus.Failed, OutboxModel.statusOf(entity("a", "rejected")))
    assertEquals(OutboxStatus.Conflict, OutboxModel.statusOf(entity("a", "rejected", conflict = "null")))
    assertNull(OutboxModel.statusOf(entity("a", "synced")))
  }

  @Test
  fun rowsPinRefusalsAndConflictsAboveTheRestOldestFirst() {
    val rows = OutboxModel.rows(
      listOf(
        entity("wait-new", "pending", queuedAt = "2026-12-01T12:00:00Z"),
        entity("wait-old", "pending", queuedAt = "2026-12-01T09:00:00Z"),
        entity("sending", "syncing"),
        entity("failed", "failed"),
        entity("conflict", "rejected", conflict = """{"properties":{"name":"Elm"}}"""),
        entity("done", "synced"),
      ),
    )
    assertEquals(listOf("conflict", "failed", "sending", "wait-old", "wait-new"), rows.map { it.id })
  }

  @Test
  fun summaryCountsEveryRowNotYetSent() {
    val rows = OutboxModel.rows(
      listOf(
        entity("1", "pending"),
        entity("2", "pending"),
        entity("3", "syncing"),
        entity("4", "failed"),
        entity("5", "rejected", conflict = "null"),
      ),
    )
    val s = OutboxModel.summary(rows)
    assertEquals(OutboxSummary(waiting = 2, sending = 1, failed = 1, conflict = 1), s)
    assertEquals(5, s.total)
    assertEquals(3, s.sendable)
  }

  @Test
  fun actionsPerState() {
    val r = OutboxModel.rows(
      listOf(
        entity("w", "pending"),
        entity("s", "syncing"),
        entity("f", "failed"),
        entity("x", "rejected"),
        entity("c", "rejected", conflict = "null"),
      ),
    ).associateBy { it.id }
    assertTrue(r.getValue("f").canRetry)
    assertFalse(r.getValue("c").canRetry)
    assertTrue(r.getValue("c").canReapply)
    assertFalse(r.getValue("s").canDiscard)
    assertFalse(r.getValue("w").canDiscard)
    assertFalse(r.getValue("f").canDiscard)
    assertTrue(r.getValue("x").canDiscard)
    assertTrue(r.getValue("c").canDiscard)
    assertEquals("abcdef01", r.getValue("w").shortId)
  }

  @Test
  fun aRowIsNamedByItsRecordsOwnValueWhenTheyNameIt() {
    val fields = """[{"name":"amenity_type"},{"name":"notes"}]"""
    val stored = """{"type":"Feature","properties":{"amenity_type":"Trash can","notes":"old","_observation_id":"o1"}}"""
    // An insert is named by what was queued, in the layer's field order.
    val insert = entity("a", "pending", op = "insert", props = """{"amenity_type":"Bench","_observation_id":"o1"}""")
    assertEquals("Bench", OutboxModel.titleOf(insert, fields, null))
    // An update that only changes the notes is still named by the record, not by the note.
    val update = entity("b", "pending", op = "update", props = """{"notes":"fixed the lid"}""")
    assertEquals("Trash can", OutboxModel.titleOf(update, fields, stored))
    // A delete has no queued values: the stored record names it.
    assertEquals("Trash can", OutboxModel.titleOf(entity("d", "pending", op = "delete", props = null), fields, stored))
    // An update the phone holds no record for (a live-map edit) is not named by the fields it changed.
    assertNull(OutboxModel.titleOf(update, fields, null))
    // The name stored when the change was queued wins, and covers a live-map update with no stored record.
    assertEquals("Trash can", OutboxModel.titleOf(update.copy(label = "Trash can"), fields, null))
    // Nothing to name it by: no title, so the screen falls back to the layer and short id.
    assertNull(OutboxModel.titleOf(entity("c", "pending", props = null), fields, null))
    assertEquals("Bench", OutboxModel.rows(listOf(insert), titles = mapOf("a" to "Bench")).single().title)
  }

  @Test
  fun reasonKeepsTheEnvelopeAndTheServersOwnSentence() {
    val reason = OutboxModel.parseReason(
      """{"code":"sync.serverRefusedWithStatus","params":{"serverMessage":"Species is not allowed.","status":422}}""",
    )!!
    assertEquals("sync.serverRefusedWithStatus", reason.code)
    assertEquals("Species is not allowed.", reason.serverMessage)
    assertEquals("422", reason.params["status"])
  }

  @Test
  fun aWriteRefusedForAViewOnlyLayerIsKeptWithTheServersSentenceAndCanBeRetried() {
    val refused = entity(
      "a",
      "rejected",
      failure = """{"code":"sync.serverRefused","params":{"serverMessage":"This layer is view only in this collection."}}""",
    )
    val row = OutboxModel.toRow(refused)!!
    assertEquals("the record stays on the phone with its values", "Oak", row.queued.first { it.first == "name" }.second)
    assertEquals("This layer is view only in this collection.", row.reason!!.serverMessage)
    assertTrue("Retry is offered", row.canRetry)
    assertTrue("so is discarding it, by the person", row.canDiscard)
  }

  @Test
  fun reasonFromPlainTextOrUnknownShapeIsNeverBlank() {
    val legacy = OutboxModel.parseReason("Network went away")!!
    assertEquals("legacy.text", legacy.code)
    assertEquals("Network went away", legacy.params["text"])
    assertNull(OutboxModel.parseReason(null))
    assertNull(OutboxModel.parseReason("  "))
    assertEquals("future.code", OutboxModel.parseReason("""{"code":"future.code"}""")!!.code)
  }

  @Test
  fun propertiesLeaveSystemKeysAndNullsOutAndCutLongValues() {
    val long = "x".repeat(200)
    val values = OutboxModel.describeProperties(
      """{"name":"Oak","_global_id":"g","_observation_id":"o","gone":null,"notes":"$long","count":3}""",
    )
    assertEquals(listOf("name", "notes", "count"), values.map { it.first })
    assertEquals("Oak", values[0].second)
    assertEquals(80, values[1].second.length)
    assertEquals("3", values[2].second)
  }

  @Test
  fun propertiesAcceptAFeatureAndShowAtMostEight() {
    val feature = """{"type":"Feature","properties":{"a":1,"b":2,"c":3,"d":4,"e":5,"f":6,"g":7,"h":8,"i":9}}"""
    assertEquals(listOf("a", "b", "c", "d", "e", "f", "g", "h"), OutboxModel.describeProperties(feature).map { it.first })
    assertTrue(OutboxModel.describeProperties("not json").isEmpty())
    assertTrue(OutboxModel.describeProperties(null).isEmpty())
  }

  @Test
  fun serverVersionIsDeletedForNullAndValuesOtherwise() {
    assertEquals(ServerVersion.Deleted, OutboxModel.serverVersion("null"))
    assertEquals(ServerVersion.Deleted, OutboxModel.serverVersion(null))
    val v = OutboxModel.serverVersion("""{"type":"Feature","properties":{"name":"Elm","_observation_id":"o2"}}""")
    assertEquals(ServerVersion.Values(listOf("name" to "Elm")), v)
  }

  @Test
  fun conflictRowCarriesBothVersions() {
    val row = OutboxModel.toRow(
      entity("c", "rejected", conflict = """{"properties":{"name":"Elm"}}""", failure = """{"code":"sync.conflict"}"""),
    )!!
    assertEquals(listOf("name" to "Oak"), row.queued)
    assertEquals(ServerVersion.Values(listOf("name" to "Elm")), row.server)
    assertEquals("sync.conflict", row.reason?.code)
  }

  @Test
  fun rowsLandInTheSectionThatSaysWhatToDoWithThem() {
    assertEquals(OutboxSection.NeedsYou, OutboxSection.of(OutboxStatus.Conflict))
    assertEquals(OutboxSection.NeedsYou, OutboxSection.of(OutboxStatus.Failed))
    assertEquals(OutboxSection.Sending, OutboxSection.of(OutboxStatus.Sending))
    assertEquals(OutboxSection.Waiting, OutboxSection.of(OutboxStatus.Waiting))
  }

  @Test
  fun needsYouCountsRefusedAndConflictedButSendableLeavesConflictsOut() {
    val rows = OutboxModel.rows(
      listOf(
        entity("a", "pending"),
        entity("b", "failed"),
        entity("c", "rejected", conflict = "null"),
        entity("d", "rejected", failure = "{\"code\":\"sync.serverRefused\"}"),
      ),
    )
    val summary = OutboxModel.summary(rows)
    assertEquals(3, summary.needsYou)
    assertEquals(3, summary.sendable)
  }

  @Test
  fun unsentEditsAreCountedPerCollectionWithTheOnesThatNeedAPersonSeparate() {
    fun inCollection(e: QueueEntity, c: String) = e.copy(collectionId = c)
    val rows = OutboxModel.rows(
      listOf(
        inCollection(entity("a", "pending"), "dc-1"),
        inCollection(entity("b", "pending"), "dc-1"),
        inCollection(entity("c", "failed"), "dc-1"),
        inCollection(entity("d", "pending"), "dc-2"),
        inCollection(entity("e", "synced"), "dc-3"),
      ),
    )
    val by = OutboxModel.byCollection(rows)
    assertEquals(CollectionOutbox(total = 3, needsYou = 1), by["dc-1"])
    assertEquals(CollectionOutbox(total = 1, needsYou = 0), by["dc-2"])
    assertNull(by["dc-3"])
  }
}
