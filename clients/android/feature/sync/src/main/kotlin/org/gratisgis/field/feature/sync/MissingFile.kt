// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.engine.PendingFiles

/**
 * A write that names a file the phone no longer has is not sent without it: it fails with this reason, where the person
 * sees it. "Send without the missing file" ([sendWithout]) takes those placeholders out of that write, and only that write.
 */
object MissingFile {
  const val MARKER = "missing on this phone"

  fun failure(): Throwable = IllegalStateException("A file for this record is $MARKER.")

  fun isMissing(failureJson: String?): Boolean = failureJson?.contains(MARKER) == true

  /** Take the placeholders whose file is not on this phone out of the row and put it back in line. False when nothing changed. */
  suspend fun sendWithout(db: FieldDatabase, row: QueueEntity, scope: AccountScope): Boolean {
    val current = db.queue().get(row.collectionId, row.id) ?: return false
    if (current.syncStatus == "syncing" || !isMissing(current.failureJson)) return false
    val props = current.propertiesJson?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() } ?: return false
    var out = props
    for (id in PendingFiles.all(props)) {
      val file = db.blobs().get(id)
      if (file == null || !scope.ownsBlob(file)) out = PendingFiles.remove(out, id)
    }
    if (out == props) return false
    db.queue().upsert(current.copy(propertiesJson = out.toString()))
    db.queue().requeue(current.collectionId, current.id)
    return true
  }
}

/** The part of the entry-file sweep that needs no network, for right after the person discards a write. */
object EntryFileSweep {
  suspend fun local(db: FieldDatabase, blobs: org.gratisgis.field.core.database.BlobStore, collectionId: String, scope: AccountScope) {
    val files = db.blobs().forCollection(collectionId).filter { it.fieldKey?.contains('[') == true && scope.ownsBlob(it) }
    val queued = db.queue().forCollection(collectionId)
    for (b in files) {
      val named = queued.filter { it.dataLayerId == b.dataLayerId && it.layerKey == b.layerKey && it.globalId == b.globalId }
        .flatMap { r -> r.propertiesJson?.let { runCatching { PendingFiles.all(Json.parseToJsonElement(it)) }.getOrNull() }.orEmpty() }
      if (b.id in named || b.state == org.gratisgis.field.core.database.BlobStates.HELD || b.state == org.gratisgis.field.core.database.BlobStates.UPLOADING) continue
      if (b.state == org.gratisgis.field.core.database.BlobStates.REMOVED) { blobs.delete(b.id); continue }
      if (org.gratisgis.field.core.database.BlobStates.isStranded(b.state, b.failureJson) || b.storageKey != null) continue
      val reason = """{"code":"${org.gratisgis.field.core.database.BlobStates.ENTRY_GONE}","params":{"error":"No write on this phone names this file any more."}}"""
      db.blobs().settle(b.id, org.gratisgis.field.core.database.BlobStates.FAILED, b.retryCount, reason)
    }
  }
}
