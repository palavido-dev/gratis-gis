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

/** The questions whose file would be left out by [MissingFile.sendWithout], by their names, for the question asked first. */
suspend fun MissingFile.lostQuestions(db: FieldDatabase, row: QueueEntity, scope: AccountScope): List<String> {
  val props = row.propertiesJson?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() } ?: return emptyList()
  val gone = PendingFiles.all(props).filter { id -> db.blobs().get(id)?.let { scope.ownsBlob(it) } != true }.toSet()
  fun walk(o: JsonObject, out: MutableList<String>) {
    for ((key, v) in o) {
      if (PendingFiles.all(v).none { it in gone }) continue
      val entries = (v as? kotlinx.serialization.json.JsonArray)?.filterIsInstance<JsonObject>().orEmpty()
      if (entries.isNotEmpty() && entries.any { PendingFiles.idOf(it) == null }) entries.forEach { walk(it, out) } else out.add(key)
    }
  }
  val labels = questionLabels(db, row)
  return buildList { walk(props, this) }.filter { !it.startsWith("_") }.distinct().map { labels[it] ?: it }
}

/** The form's own words for each question, by the key its answer is stored under; empty when the layer has no saved form. */
private suspend fun questionLabels(db: FieldDatabase, row: QueueEntity): Map<String, String> {
  val formId = db.layers().get(row.collectionId, row.dataLayerId, row.layerKey)?.boundFormItemId ?: return emptyMap()
  val schema = db.forms().get(formId)?.schemaJson?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() } ?: return emptyMap()
  val out = HashMap<String, String>()
  fun text(o: JsonObject, k: String) = (o[k] as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content
  fun visit(el: kotlinx.serialization.json.JsonElement?) {
    for (e in (el as? kotlinx.serialization.json.JsonArray).orEmpty()) {
      val q = e as? JsonObject ?: continue
      val key = text(q["bindTo"] as? JsonObject ?: JsonObject(emptyMap()), "column") ?: text(q, "id")
      val label = text(q, "label")
      if (key != null && !label.isNullOrBlank()) out.putIfAbsent(key, label)
      visit(q["children"])
    }
  }
  visit(schema["questions"])
  return out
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
