// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import androidx.room.withTransaction
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.engine.PendingFiles
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalError
import org.gratisgis.field.core.network.RegisterAttachmentRequest
import java.io.File
import java.io.IOException
import java.time.Instant

/** What one pass over a collection's captured files did. */
data class BlobDrainResult(
  val uploaded: Int = 0,
  val failed: Int = 0,
  val rejected: Int = 0,
  /** Files a later drain can still send: not held for an open form, not parked for a person. */
  val remaining: Int = 0,
  val errors: List<SyncError> = emptyList(),
)

/**
 * Upload the files captured for a collection, after their features are
 * on the server. Mirrors the web drain's blob walk in `offline-sync.ts`:
 * the feature first, then that feature's blobs, each deleted only after
 * the server has registered it.
 *
 * For one file:
 *  1. `POST /api/storage/presign-upload` with the type and size;
 *  2. `PUT` the bytes to the signed URL, with no Authorization header;
 *  3. `POST .../features/{globalId}/attachments` to register the object.
 *
 * Steps 1 and 2 are skipped on a retry once the row holds the storage
 * key, so a failed registration does not upload the bytes twice. The
 * file and row are deleted after step 3 answers 2xx, never before.
 *
 * A file whose feature is still queued as an insert waits: registering
 * against a feature the server does not have yet would 404. Outcomes
 * come from the engine's `sync.outcome`, the same table as feature rows.
 * Only this account's files for this portal are sent.
 */
internal class BlobDrain(
  private val db: FieldDatabase,
  private val engine: FieldEngine,
  private val portal: PortalClient,
  private val blobs: BlobStore,
  private val sessionMatches: (AccountScope) -> Boolean,
  /** Called per file and each time bytes of an upload leave the phone, so a stall watchdog sees movement. */
  private val onProgress: () -> Unit = {},
) {

  suspend fun drain(collectionId: String, scope: AccountScope, manual: Boolean): BlobDrainResult {
    // Layer attachments only: a form's photos (they have a question key) ride with the feature's insert.
    val mine = db.blobs().forCollection(collectionId).filter { it.fieldKey == null && scope.ownsBlob(it) && scope.samePortal(it.portal) }
    if (mine.isEmpty()) return BlobDrainResult()
    // A feature whose insert has not landed has no place for its files yet.
    val waitingForInsert = db.queue().forCollection(collectionId)
      .filter { it.op == "insert" }
      .map { Triple(it.dataLayerId, it.layerKey, it.globalId) }
      .toSet()

    var uploaded = 0
    var failed = 0
    var rejected = 0
    val errors = mutableListOf<SyncError>()
    for (row in mine) {
      onProgress()
      // The session moved to another account: the token now belongs to someone else.
      if (!sessionMatches(scope)) break
      if (Triple(row.dataLayerId, row.layerKey, row.globalId) in waitingForInsert) continue
      if (!claimable(row, manual)) continue
      val claimed = db.blobs().claim(row.id, row.state, row.lastAttemptAt, Instant.now().toString()) == 1
      if (!claimed) continue

      when (val outcome = upload(row)) {
        is Outcome.Done -> {
          blobs.delete(row.id)
          uploaded += 1
        }
        is Outcome.NoAnswer -> {
          // Not the file's fault: back to what it was, no attempt counted.
          db.blobs().settle(row.id, BlobStates.afterNoAnswer(row.state), row.retryCount, row.failureJson)
          failed += 1
          errors += SyncError(row.id, "attachment", row.layerKey, outcome.reason, terminal = false)
        }
        is Outcome.Refused -> {
          db.blobs().settle(row.id, BlobStates.afterRefusal(outcome.terminal), row.retryCount + 1, outcome.reason.toString())
          if (outcome.terminal) rejected += 1 else failed += 1
          errors += SyncError(row.id, "attachment", row.layerKey, outcome.reason, outcome.terminal)
        }
      }
    }
    // What a later drain can still do something about: not files held for an open form, not files parked for a person.
    val remaining = db.blobs().forCollection(collectionId).count {
      it.fieldKey == null && scope.ownsBlob(it) && scope.samePortal(it.portal) &&
        it.state != BlobStates.HELD && it.state != BlobStates.REJECTED
    }
    return BlobDrainResult(uploaded, failed, rejected, remaining, errors)
  }

  /**
   * Whether the engine lets this file be picked up now: the same retry
   * ladder, stale-claim time and "Sync now skips the wait" rule as a
   * queued row (`queue.isClaimable`). A held file is never sent.
   */
  internal suspend fun claimable(row: BlobEntity, manual: Boolean): Boolean {
    val status = BlobStates.engineStatus(row.state) ?: return false
    return engine.callOrThrow(
      "queue.isClaimable",
      buildJsonObject {
        put(
          "row",
          buildJsonObject {
            put("dataLayerId", JsonPrimitive(row.dataLayerId))
            put("layerKey", JsonPrimitive(row.layerKey))
            put("globalId", JsonPrimitive(row.globalId))
            put("queuedAt", JsonPrimitive(row.capturedAt))
            put("syncStatus", JsonPrimitive(status))
            row.lastAttemptAt?.let { put("lastAttemptAt", JsonPrimitive(it)) }
            put("retryCount", JsonPrimitive(row.retryCount))
          },
        )
        put("nowMs", JsonPrimitive(System.currentTimeMillis()))
        put("options", buildJsonObject { put("ignoreBackoff", JsonPrimitive(manual)) })
      },
    ).jsonPrimitive.content.toBoolean()
  }

  private sealed interface Outcome {
    data object Done : Outcome
    data class NoAnswer(val reason: JsonObject) : Outcome
    data class Refused(val reason: JsonObject, val terminal: Boolean) : Outcome
  }

  private suspend fun upload(row: BlobEntity): Outcome =
    try {
      uploadOnce(row)
    } catch (t: Throwable) {
      // Only the drain itself being cancelled escapes. The row stays
      // 'uploading' and the stale-claim rule hands it to the next drain.
      currentCoroutineContext().ensureActive()
      Outcome.Refused(message("sync.unexpected", "error" to JsonPrimitive(t.message ?: t.toString())), terminal = false)
    }

  private suspend fun uploadOnce(row: BlobEntity): Outcome {
    val file = File(row.filePath)
    return try {
      val stored = storeBytes(row)
      val key = stored.first
      val url = stored.second
      portal.registerAttachment(
        row.dataLayerId,
        row.layerKey,
        row.globalId,
        RegisterAttachmentRequest(
          fileName = row.fileName,
          mime = row.mimeType,
          sizeBytes = row.sizeBytes,
          storageKey = key,
          storageUrl = url,
        ),
      )
      Outcome.Done
    } catch (e: PortalError) {
      val verdict = engine.callOrThrow(
        "sync.outcome",
        buildJsonObject {
          put("status", JsonPrimitive(e.status))
          put("op", JsonPrimitive("insert"))
          if (e is PortalError.Auth && e.code != null) put("code", JsonPrimitive(e.code))
        },
      ).jsonPrimitive.content
      val reason = message(
        "sync.serverRefusedWithStatus",
        "serverMessage" to JsonPrimitive(e.message ?: ""),
        "status" to JsonPrimitive(e.status),
      )
      Outcome.Refused(reason, terminal = verdict == "rejected")
    } catch (e: IOException) {
      Outcome.NoAnswer(message("sync.networkUnavailableDetail", "error" to JsonPrimitive(e.message ?: e.toString())))
    }
  }

  /**
   * Make sure the file's bytes are in object storage and return the
   * storage key and URL. A file stored within the last day (the row holds
   * its key and time) is not sent again. Throws a [PortalError] for a refusal, an
   * [IOException] when there is no answer.
   */
  internal suspend fun storeBytes(row: BlobEntity): Pair<String, String> {
    val haveKey = row.storageKey
    val haveUrl = row.storageUrl
    // Only while the object is young enough to still be there: the
    // server drops an upload nothing has claimed after 48 hours.
    if (haveKey != null && haveUrl != null && BlobStates.canReuseStorage(row.storedAt, System.currentTimeMillis())) {
      return haveKey to haveUrl
    }
    val file = File(row.filePath)
    if (!file.isFile) throw PortalError.Validation(422, "The file ${row.fileName} is no longer on the device.")
    // Read from the file as it is sent: a 25 MB clip is never held in memory whole.
    val size = file.length()
    val presign = portal.presignAttachmentUpload(row.mimeType, size)
    val cap = presign.maxBytes
    if (cap != null && size > cap) {
      throw PortalError.Validation(422, "The file ${row.fileName} is $size bytes; this portal accepts at most $cap.")
    }
    portal.putPresignedFile(presign.uploadUrl, file, row.mimeType, onBytes = onProgress)
    db.blobs().setStorage(row.id, presign.key, presign.publicUrl, Instant.now().toString())
    return presign.key to presign.publicUrl
  }

  /**
   * Upload the photos a form captured for this queued insert and
   * return the answers to merge into its properties, the way the web
   * runtime does before it posts the feature: for each question, a list
   * of `{name, mimeType, sizeBytes, url, key}`. Held photos (the form
   * is not submitted) and other accounts' are left out. A failure
   * leaves the files and any storage keys already recorded, so a retry
   * only sends what is missing; it surfaces as the insert's own
   * failure, through the same `sync.outcome` mapping.
   */
  suspend fun uploadFormPhotos(row: QueueEntity, scope: AccountScope): JsonObject = uploadFormPhotosTracked(row, scope).answers

  /** [uploadFormPhotos], also naming the files that went up, so only those are deleted once the write lands. */
  suspend fun uploadFormPhotosTracked(row: QueueEntity, scope: AccountScope): UploadedPhotos {
    val photos = formPhotos(row, scope)
    if (photos.isEmpty()) return UploadedPhotos(JsonObject(emptyMap()), emptyList())
    // Mark them before anything goes out, so an insert whose answer is lost can name exactly its photos.
    if (row.op == "insert") for (photo in photos) if (photo.state != BlobStates.INSERT_SENT) db.blobs().upsert(photo.copy(state = BlobStates.INSERT_SENT))
    val byQuestion = linkedMapOf<String, MutableList<JsonObject>>()
    val ofEntries = linkedMapOf<String, JsonObject>()
    for (photo in photos) {
      onProgress()
      // The stored key is written to the file's row before anything is sent, so a kill cannot cause a second upload.
      val (key, url) = storeBytes(photo)
      val descriptor = buildJsonObject {
        put("name", JsonPrimitive(photo.fileName))
        put("mimeType", JsonPrimitive(photo.mimeType))
        put("sizeBytes", JsonPrimitive(photo.sizeBytes))
        put("url", JsonPrimitive(url))
        put("key", JsonPrimitive(key))
        VideoAnswer.durationSec(photo)?.let { put("durationSec", JsonPrimitive(it)) }
      }
      // A file of an entry is named by a placeholder in the answer; the others by their question.
      if (isEntryFile(photo)) ofEntries[photo.id] = descriptor else byQuestion.getOrPut(photo.fieldKey!!) { mutableListOf() } += descriptor
    }
    return UploadedPhotos(
      JsonObject(byQuestion.mapValues { (_, list) -> kotlinx.serialization.json.JsonArray(list) }),
      photos.map { it.id },
      ofEntries,
    )
  }

  /**
   * Whether the record `row` creates may go out without its photos, which then follow. A portal that adds photos
   * to a person's own record whatever the collection allows ([CollectionFieldAccess.photosAfterRecord]) always
   * takes them. An older portal takes them as an edit, which needs: this account may edit the layer and the
   * collection has no own-edit window (a window refuses the edit of the person's own record). Either way, no
   * photo answer may be a required field of the layer (the portal refuses a record without it). A layer whose
   * access this phone never learned keeps the old order: photos, then record.
   */
  suspend fun recordFirst(row: QueueEntity): Boolean {
    // A file in a repeating group's entry goes into that entry, which the record carries: it is sent first.
    if (db.blobs().forFeature(row.collectionId, row.dataLayerId, row.layerKey, row.globalId).any { isEntryFile(it) }) return false
    val owner = row.ownerUserId
    val ownerPortal = row.portal
    val access = CollectionFieldAccess.load(db, row.collectionId, if (owner != null && ownerPortal != null) AccountScope(owner, ownerPortal) else null) ?: return false
    if (!access.photosAfterRecord) {
      if (access.hasOwnEditWindow) return false
      if (access.entry(row.dataLayerId, row.layerKey)?.canEdit != true) return false
    }
    val questions = db.blobs().forFeature(row.collectionId, row.dataLayerId, row.layerKey, row.globalId).mapNotNull { it.fieldKey }.toSet()
    if (questions.isEmpty()) return true
    // A layer this phone holds no schema for has no required field it knows of: the portal's answer stands.
    val fields = db.layers().get(row.collectionId, row.dataLayerId, row.layerKey)?.fieldsJson
      ?.let { runCatching { Json.parseToJsonElement(it) as? kotlinx.serialization.json.JsonArray }.getOrNull() } ?: return true
    val required = fields.mapNotNull { it as? JsonObject }.filter { f ->
      (f["nullable"] as? JsonPrimitive)?.content == "false"
    }.mapNotNull { (it["name"] as? JsonPrimitive)?.content }.toSet()
    return questions.none { it in required }
  }

  /** Remove exactly these files. A photo released for a later edit while this write was in flight is not among them. */
  suspend fun deleteBlobs(ids: List<String>) {
    for (id in ids) blobs.delete(id)
  }

  /** A file taken for an entry of a repeating group: its key names the answer path with positions, a question's does not. */
  private fun isEntryFile(b: BlobEntity): Boolean = b.fieldKey?.contains('[') == true

  /**
   * An update never takes a photo an insert already carried; an insert takes it again when it is retried. A file of an
   * entry goes with the writes whose answer names it with a placeholder, and with no other.
   */
  private suspend fun formPhotos(row: QueueEntity, scope: AccountScope): List<BlobEntity> {
    val named = namedBy(row)
    return db.blobs().forFeature(row.collectionId, row.dataLayerId, row.layerKey, row.globalId).filter {
      it.fieldKey != null && scope.ownsBlob(it) && scope.samePortal(it.portal) && it.state != BlobStates.HELD &&
        it.state != BlobStates.REMOVED && !BlobStates.isStranded(it.state, it.failureJson) &&
        if (isEntryFile(it)) it.id in named else (row.op == "insert" || it.state != BlobStates.INSERT_SENT)
    }
  }

  /** The ids of the files this write's answer names with a placeholder. */
  private fun namedBy(row: QueueEntity): Set<String> =
    row.propertiesJson?.let { runCatching { PendingFiles.all(Json.parseToJsonElement(it)) }.getOrNull() }.orEmpty()

  /**
   * A write that has landed: in one transaction, put each uploaded entry file's descriptor in place of its placeholder
   * in the record's other unsent writes, and drop the file's row. Then the files themselves go. A file of the question
   * (not of an entry) is simply deleted, as before.
   */
  suspend fun landed(row: QueueEntity, ids: List<String>) {
    if (ids.isEmpty()) return
    val rows = ids.mapNotNull { db.blobs().get(it) }
    val entryRows = rows.filter { isEntryFile(it) && it.storageKey != null && it.storageUrl != null }
    if (entryRows.isNotEmpty()) {
      // A clip's length is read from its file before the transaction, which only touches the database.
      val descriptors = entryRows.associate { it.id to descriptorOf(it) }
      db.withTransaction {
        val others = db.queue().forFeature(row.collectionId, row.dataLayerId, row.layerKey, row.globalId).filter { it.id != row.id }
        for (other in others) {
          val text = other.propertiesJson ?: continue
          var props = runCatching { Json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: continue
          val before = props
          for (b in entryRows) props = PendingFiles.resolve(props, b.id, descriptors.getValue(b.id))
          if (props != before) db.queue().upsert(other.copy(propertiesJson = props.toString()))
        }
        for (b in entryRows) db.blobs().delete(b.id)
      }
    }
    // The rows of entry files went with the transaction above, so their files are removed from the rows read before it.
    for (b in rows) if (b in entryRows) blobs.removeFileOf(b) else blobs.delete(b.id)
  }

  private fun descriptorOf(b: BlobEntity): JsonObject = buildJsonObject {
    put("name", JsonPrimitive(b.fileName))
    put("mimeType", JsonPrimitive(b.mimeType))
    put("sizeBytes", JsonPrimitive(b.sizeBytes))
    put("url", JsonPrimitive(b.storageUrl))
    put("key", JsonPrimitive(b.storageKey))
    VideoAnswer.durationSec(b)?.let { put("durationSec", JsonPrimitive(it)) }
  }

  /**
   * The sweep: files of entries that no write of the record names. One the person removed (and could not be deleted
   * then) goes. One whose descriptor the live record shows goes too: the write that named it landed. Any other that
   * never went up is flagged as having no place, for a person to keep a copy of or discard. A file still held by an
   * edit on screen, or being uploaded, is never touched. A record the portal cannot be asked about now is left alone.
   */
  suspend fun sweepEntryFiles(collectionId: String, scope: AccountScope) {
    val mine = db.blobs().forCollection(collectionId).filter { isEntryFile(it) && scope.ownsBlob(it) && scope.samePortal(it.portal) }
    val byFeature = mine.groupBy { Triple(it.dataLayerId, it.layerKey, it.globalId) }
    for ((feature, files) in byFeature) {
      val (dataLayerId, layerKey, globalId) = feature
      val named = db.queue().forFeature(collectionId, dataLayerId, layerKey, globalId).flatMap { namedBy(it) }.toSet()
      var live: String? = null
      var asked = false
      for (b in files) {
        if (b.id in named || b.state == BlobStates.HELD || b.state == BlobStates.UPLOADING) continue
        if (b.state == BlobStates.REMOVED) { blobs.delete(b.id); continue }
        if (BlobStates.isStranded(b.state, b.failureJson)) continue
        if (b.storageKey == null) {
          db.blobs().settle(b.id, BlobStates.FAILED, b.retryCount, message(BlobStates.ENTRY_GONE, "error" to JsonPrimitive("No write on this phone names this file any more.")).toString())
          continue
        }
        // It went up, but only the portal can say whether the write that named it landed.
        if (!asked) {
          asked = true
          live = portal.getFeaturesByEntityChecked(dataLayerId, layerKey, globalId, collectionId)
        }
        if (live == null) continue
        if (live.contains("\"${b.storageKey}\"")) blobs.delete(b.id)
        else db.blobs().settle(b.id, BlobStates.FAILED, b.retryCount, message(BlobStates.ENTRY_GONE, "error" to JsonPrimitive("No write on this phone names this file any more.")).toString())
      }
    }
  }

  /** The form photos an earlier attempt of this insert took with it: they went up with the feature that is now on the server. */
  suspend fun insertSentPhotoIds(row: QueueEntity, scope: AccountScope): List<String> =
    db.blobs().forFeature(row.collectionId, row.dataLayerId, row.layerKey, row.globalId)
      .filter { it.fieldKey != null && scope.ownsBlob(it) && scope.samePortal(it.portal) && it.state == BlobStates.INSERT_SENT }
      .map { it.id }

  private fun message(code: String, vararg params: Pair<String, JsonPrimitive>): JsonObject = buildJsonObject {
    put("code", JsonPrimitive(code))
    if (params.isNotEmpty()) put("params", buildJsonObject { for ((k, v) in params) put(k, v) })
  }
}

/** The answers a form's photos became, and the files behind them. */
internal class UploadedPhotos(val answers: JsonObject, val blobIds: List<String>, val ofEntries: Map<String, JsonObject> = emptyMap())

/** Joins the photo descriptors a record has with ones just uploaded. */
internal object PhotoDescriptors {
  private val json = Json { ignoreUnknownKeys = true }

  /**
   * [existing] is what the record holds for a photo question (a list of
   * descriptors, or that list as JSON text, or nothing); [added] the new
   * descriptors. Existing ones come first and are kept as they are; a new
   * one whose `key` is already among them is left out.
   */
  fun merge(existing: kotlinx.serialization.json.JsonElement?, added: kotlinx.serialization.json.JsonElement): kotlinx.serialization.json.JsonArray {
    val old: List<kotlinx.serialization.json.JsonElement> = when (existing) {
      is kotlinx.serialization.json.JsonArray -> existing
      is JsonPrimitive -> if (existing.isString) {
        runCatching { json.parseToJsonElement(existing.content) as? kotlinx.serialization.json.JsonArray }.getOrNull() ?: emptyList()
      } else {
        emptyList()
      }
      else -> emptyList()
    }
    val have = old.mapNotNull { ((it as? JsonObject)?.get("key") as? JsonPrimitive)?.content }.toSet()
    val fresh = (added as? kotlinx.serialization.json.JsonArray).orEmpty().filter { el ->
      val key = ((el as? JsonObject)?.get("key") as? JsonPrimitive)?.content
      key == null || key !in have
    }
    return kotlinx.serialization.json.JsonArray(old + fresh)
  }
}
