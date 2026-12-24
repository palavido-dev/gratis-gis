// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.gratisgis.field.core.database.AccountScope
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
    val bytes = file.readBytes()
    val presign = portal.presignAttachmentUpload(row.mimeType, bytes.size.toLong())
    val cap = presign.maxBytes
    if (cap != null && bytes.size > cap) {
      throw PortalError.Validation(422, "The file ${row.fileName} is ${bytes.size} bytes; this portal accepts at most $cap.")
    }
    portal.putPresigned(presign.uploadUrl, bytes, row.mimeType, onBytes = onProgress)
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
    flagOrphanEntryFiles(row, scope)
    val photos = formPhotos(row, scope)
    if (photos.isEmpty()) return UploadedPhotos(JsonObject(emptyMap()), emptyList())
    // Mark them before anything goes out, so an insert whose answer is lost can name exactly its photos.
    if (row.op == "insert") for (photo in photos) if (photo.state != BlobStates.INSERT_SENT) db.blobs().upsert(photo.copy(state = BlobStates.INSERT_SENT))
    val byQuestion = linkedMapOf<String, MutableList<JsonObject>>()
    for (photo in photos) {
      onProgress()
      val (key, url) = storeBytes(photo)
      byQuestion.getOrPut(photo.fieldKey!!) { mutableListOf() } += buildJsonObject {
        put("name", JsonPrimitive(photo.fileName))
        put("mimeType", JsonPrimitive(photo.mimeType))
        put("sizeBytes", JsonPrimitive(photo.sizeBytes))
        put("url", JsonPrimitive(url))
        put("key", JsonPrimitive(key))
      }
    }
    return UploadedPhotos(
      JsonObject(byQuestion.mapValues { (_, list) -> kotlinx.serialization.json.JsonArray(list) }),
      photos.map { it.id },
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
    if (db.blobs().forFeature(row.collectionId, row.dataLayerId, row.layerKey, row.globalId).any { it.fieldKey?.let(EntryFiles::isEntryKey) == true }) return false
    val access = CollectionFieldAccess.load(db, row.collectionId) ?: return false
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

  /**
   * Remove the files a write that has landed sent, except a file of an entry another unsent write of the record still
   * holds: that write places it too (the descriptor is kept by its storage key), and the last one to land removes it.
   */
  suspend fun deleteBlobsOf(row: QueueEntity, ids: List<String>) {
    val elsewhere = entryIdsElsewhere(row)
    for (id in ids) {
      val key = db.blobs().get(id)?.fieldKey
      if (key != null && EntryFiles.isEntryKey(key) && EntryFiles.idsInKey(key).all { it in elsewhere }) continue
      blobs.delete(id)
    }
  }

  /** An update never takes a photo an insert already carried; an insert takes it again when it is retried. */
  private suspend fun formPhotos(row: QueueEntity, scope: AccountScope): List<BlobEntity> {
    val present = entryIdsOf(row)
    return db.blobs().forFeature(row.collectionId, row.dataLayerId, row.layerKey, row.globalId).filter {
      it.fieldKey != null && scope.ownsBlob(it) && scope.samePortal(it.portal) && it.state != BlobStates.HELD &&
        // A file with no place left in its record is never sent.
        !BlobStates.isStranded(it.state, it.failureJson) &&
        // (A file of an entry is placed by every write that holds the entry, de-duplicated by its storage key.)
        (row.op == "insert" || it.state != BlobStates.INSERT_SENT || EntryFiles.isEntryKey(it.fieldKey!!)) &&
        // A file of an entry goes with the write that holds the entry, and only while the entry is still there.
        (if (EntryFiles.isEntryKey(it.fieldKey!!)) EntryFiles.idsInKey(it.fieldKey!!).all { id -> id in present } else true)
    }
  }

  /** The entry ids held by the other unsent writes of the same record: an edit made while an earlier one still waits carries them too. */
  private suspend fun entryIdsElsewhere(row: QueueEntity): Set<String> =
    db.queue().forFeature(row.collectionId, row.dataLayerId, row.layerKey, row.globalId)
      .filter { it.id != row.id }.flatMap { entryIdsOf(it) }.toSet()

  private fun entryIdsOf(row: QueueEntity): Set<String> =
    row.propertiesJson?.let { runCatching { EntryFiles.all(Json.parseToJsonElement(it)) }.getOrNull() }.orEmpty()

  /**
   * Files held for an entry the record no longer has, for a reason other than the person removing that entry
   * (removing it deletes its files). They are not uploaded and not deleted: each is marked failed, with a plain
   * reason, so it shows as needing attention and stays on the phone. Returns how many.
   */
  suspend fun flagOrphanEntryFiles(row: QueueEntity, scope: AccountScope): Int {
    if (row.op != "insert" && row.op != "update") return 0
    // An entry another unsent write of the record holds still has a place: its files wait for that write.
    val present = entryIdsOf(row) + entryIdsElsewhere(row)
    var n = 0
    for (b in db.blobs().forFeature(row.collectionId, row.dataLayerId, row.layerKey, row.globalId)) {
      val key = b.fieldKey ?: continue
      if (!EntryFiles.isEntryKey(key) || !scope.ownsBlob(b) || b.state == BlobStates.HELD) continue
      if (EntryFiles.idsInKey(key).all { it in present }) continue
      if (!BlobStates.isStranded(b.state, b.failureJson)) db.blobs().settle(b.id, BlobStates.FAILED, b.retryCount, message(BlobStates.ENTRY_GONE, "error" to JsonPrimitive("The entry this file was taken for is no longer in the record.")).toString())
      n += 1
    }
    return n
  }

  /**
   * Files uploaded for entries the version the person kept does not hold (they chose the server's version over theirs):
   * they are not placed and not deleted. Each is marked failed with a plain reason and stays on the phone. Returns their ids.
   */
  suspend fun flagUnplacedEntryFiles(row: QueueEntity, scope: AccountScope, keys: Set<String>): Set<String> {
    val out = mutableSetOf<String>()
    val elsewhere = entryIdsElsewhere(row)
    for (b in db.blobs().forFeature(row.collectionId, row.dataLayerId, row.layerKey, row.globalId)) {
      val key = b.fieldKey ?: continue
      if (key !in keys || !scope.ownsBlob(b)) continue
      // Another unsent write of the record still holds the entry: its file is left alone for that write, not flagged.
      if (EntryFiles.idsInKey(key).all { it in elsewhere }) {
        out += b.id
        continue
      }
      db.blobs().settle(b.id, BlobStates.FAILED, b.retryCount, message(BlobStates.ENTRY_GONE, "error" to JsonPrimitive("The entry this file was taken for is not in the version you kept.")).toString())
      out += b.id
    }
    return out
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
internal class UploadedPhotos(val answers: JsonObject, val blobIds: List<String>)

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
