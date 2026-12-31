// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.database.deleteByGlobalIds
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.engine.PendingFiles
import org.gratisgis.field.core.network.FeatureInsert
import org.gratisgis.field.core.network.InsertFeaturesRequest
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalError
import java.io.IOException
import java.time.Instant

data class SyncResult(
  val processed: Int = 0,
  val synced: Int = 0,
  val failed: Int = 0,
  val rejected: Int = 0,
  val remaining: Int = 0,
  val errors: List<SyncError> = emptyList(),
  /** Captured files (photos) uploaded after their features landed, and
   *  how many are still on the device. See [BlobDrain]. */
  val blobsUploaded: Int = 0,
  val blobsRemaining: Int = 0,
)

data class SyncError(val recordId: String, val op: String, val layerKey: String, val reason: JsonObject, val terminal: Boolean)

/**
 * Drain one collection's queue. Mirrors `syncQueue` in
 * apps/portal-web/src/lib/offline-sync.ts step for step:
 *
 *  - `queue.chainHeads` picks at most one row per feature, the oldest,
 *    and only when it is claimable (stale-claim reclaim and the retry
 *    backoff are inside that call).
 *  - The claim is a conditional UPDATE, so two drains cannot both send
 *    the same row.
 *  - Replay through the same routes the web runtime uses.
 *  - `sync.outcome` decides done / retry / rejected from the status.
 *  - A network failure (no response at all) restores the row without
 *    counting an attempt, so an outage does not climb the ladder.
 *  - Once claimed, a row is marked as possibly on the server
 *    (`mayHaveReachedServer`) and stays marked. A marked insert is
 *    looked up on the server before it is sent again.
 *  - Only the signed-in account's rows for this portal are sent.
 *  - A 409 on an update whose `current` already holds the queued
 *    values is this device's own earlier write whose response was
 *    lost (`sync.isOwnEditEcho`): the row is done, not a conflict,
 *    and its head rebases the later rows like a landed update.
 *  - After an update lands, the same account's later queued rows of
 *    that feature, and its cached copy, move to the head the PATCH
 *    wrote (`FeatureHeadRebase`, web `rebaseFeatureHead`).
 *  - Once the rows are done, the files captured for this collection
 *    (photos) are uploaded for features whose insert has landed
 *    ([BlobDrain]); their failures are reported in `errors` and never
 *    change a feature row's state.
 *  - Anything else thrown while replaying one row parks that row as
 *    failed with `sync.unexpected` and the drain moves on, so one bad
 *    row cannot stop the rest or sit in 'syncing'.
 */
class QueueDrain(
  private val db: FieldDatabase,
  private val engine: FieldEngine,
  private val portal: PortalClient,
  private val blobs: BlobStore,
  /**
   * Whether [AccountScope] is still who is signed in. The portal client sends
   * whatever token is current, so a row of account A must not go out after the
   * session moved to account B: the drain stops at the next row instead.
   */
  private val sessionMatches: (AccountScope) -> Boolean,
  /** Called each time the drain gets somewhere (a row done, a step finished), so a watchdog can tell a slow pass from a stuck one. */
  private val onProgress: () -> Unit = {},
) {
  private val json = Json { ignoreUnknownKeys = true }
  private val blobDrain = BlobDrain(db, engine, portal, blobs, sessionMatches, onProgress)
  private val formPhotoFollowUp = FormPhotoFollowUp(db, engine, portal, blobs, blobDrain, sessionMatches, onProgress)
  private val attachmentDeleteDrain = AttachmentDeleteDrain(db, engine, portal, sessionMatches, onProgress)

  suspend fun drain(collectionId: String, scope: AccountScope, manual: Boolean): SyncResult {
    val nowMs = System.currentTimeMillis()
    val currentUserId = scope.userId
    // A row queued on another portal is never sent here: the same ids
    // there name different features (a delete would come back 404 and
    // count as done).
    fun mine(row: QueueEntity) = scope.samePortal(row.portal)
    val all = db.queue().forCollection(collectionId).filter { mine(it) && ownedBy(it, currentUserId) }
    val byId = all.associateBy { it.id }
    val heads = engine.callOrThrow(
      "queue.chainHeads",
      buildJsonObject {
        put("rows", buildJsonArray { for (r in all) add(r.toEngineRow(json)) })
        put("nowMs", JsonPrimitive(nowMs))
        put("options", buildJsonObject { put("ignoreBackoff", JsonPrimitive(manual)) })
      },
    ).jsonArray.map { byId.getValue(it.jsonObject.getValue("id").jsonPrimitive.content) }

    // A related record waits for its parent: the portal refuses a child whose parent is not there
    // (RELATED_PARENT_MISSING). The parent is either an insert still in this queue (unsent, failed
    // or refused: the engine holds the child behind it) or already on the portal.
    val parentLinks = RelatedLinks.parentKeyLinks(RelatedLinks.load(db, collectionId))
    val unsentInserts = all.filter { it.op == "insert" }.map { it.globalId }.toMutableSet()

    var synced = 0
    var failed = 0
    var rejected = 0
    var processed = 0
    val errors = mutableListOf<SyncError>()

    for (record in heads) {
      if (!sessionMatches(scope)) break
      if (parentLinks.isNotEmpty() && waitsForParent(record, unsentInserts, parentLinks)) continue
      val attemptAt = Instant.now().toString()
      val claimed = db.queue().claim(collectionId, record.id, record.syncStatus, record.lastAttemptAt, attemptAt) == 1
      if (!claimed) continue
      // `record` was read before the claim; every write-back below keeps
      // the mark the claim set.
      val outcome = replay(record, scope)
      onProgress()
      processed += 1
      when (outcome) {
        is Replay.Done -> {
          // The cached copy goes in before the queue row goes out: the map and the details sheet read the
          // queue and the cache separately, and a read between the two steps (the phone coming back online
          // reloads the map at the same moment) must see the feature in one of them, never neither.
          if (record.op == "insert") cacheInserted(record, outcome.sent, scope)
          db.queue().delete(collectionId, record.id)
          if (record.op == "insert") unsentInserts.remove(record.globalId)
          // The photos a form captured went up with the insert or the update.
          if (record.op == "insert") {
            // The feature stays on the phone as a cached copy (written above): the map
            // and the details sheet read it from there until the next pull replaces it.
            pruneUndownloaded(record.collectionId)
            // Only the files this insert sent. A photo released by a later edit of the feature (its
            // own update row) must survive, and an insert that had already landed sent none now.
            runCatching { blobDrain.landed(record, outcome.photoIds) }
          }
          // An update deletes only the files it sent: a photo released for a second edit that
          // was saved while this one was in flight belongs to that edit's own row.
          if (record.op == "update") runCatching { blobDrain.landed(record, outcome.photoIds) }
          synced += 1
          if (record.op == "update") rebaseAfterUpdate(record, outcome.head, outcome.sent, scope)
          if (record.op == "delete" && !cacheIsAnothers(record.collectionId, scope)) runCatching {
            db.features().deleteByGlobalIds(record.collectionId, record.dataLayerId, record.layerKey, listOf(record.globalId))
            // The portal deleted its related records with it: drop the cached copies now, not at the next pull.
            removeCascadedChildren(record)
          }
        }
        is Replay.Unreachable -> {
          // Not the row's fault: restore the pre-claim status and leave
          // the attempt bookkeeping alone.
          // The request may have landed with only the answer lost.
          db.queue().upsert(
            record.copy(
              syncStatus = if (record.syncStatus == "failed") "failed" else "pending",
              mayHaveReachedServer = true,
            ),
          )
          failed += 1
          errors += SyncError(record.id, record.op, record.layerKey, outcome.reason, terminal = false)
        }
        is Replay.Refused -> {
          db.queue().upsert(
            record.copy(
              syncStatus = if (outcome.terminal) "rejected" else "failed",
              mayHaveReachedServer = true,
              failureJson = outcome.reason.toString(),
              retryCount = (record.retryCount ?: 0) + 1,
              lastAttemptAt = Instant.now().toString(),
            ),
          )
          if (outcome.terminal) rejected += 1 else failed += 1
          errors += SyncError(record.id, record.op, record.layerKey, outcome.reason, outcome.terminal)
        }
        is Replay.Conflict -> {
          db.queue().upsert(
            record.copy(
              syncStatus = "rejected",
              mayHaveReachedServer = true,
              failureJson = outcome.reason.toString(),
              conflictCurrentJson = outcome.current.toString(),
              retryCount = (record.retryCount ?: 0) + 1,
              lastAttemptAt = Instant.now().toString(),
            ),
          )
          rejected += 1
          errors += SyncError(record.id, record.op, record.layerKey, outcome.reason, terminal = true)
        }
      }
    }

    // Files of entries no unsent write names any more: deleted when they are done with, otherwise set aside for a person.
    runCatching { blobDrain.sweepEntryFiles(collectionId, scope) }
    // Photos a form captured for records that are on the server now (the record went first).
    val queuedFeatures = db.queue().forCollection(collectionId).map { Triple(it.dataLayerId, it.layerKey, it.globalId) }.toSet()
    val followUp = formPhotoFollowUp.drain(collectionId, scope, manual, queuedFeatures)
    errors += followUp.errors
    onProgress()
    val attachments = blobDrain.drain(collectionId, scope, manual)
    errors += attachments.errors
    onProgress()
    val blobResult = attachments.copy(uploaded = attachments.uploaded + followUp.uploaded, remaining = attachments.remaining + followUp.remaining)
    val deleteResult = attachmentDeleteDrain.drain(collectionId, scope, manual)
    errors += deleteResult.errors
    onProgress()

    val pending = db.queue().byStatus(collectionId, "pending").count { mine(it) && ownedBy(it, currentUserId) }
    val stillFailed = db.queue().byStatus(collectionId, "failed").count { mine(it) && ownedBy(it, currentUserId) }
    val allRejected = db.queue().byStatus(collectionId, "rejected").count { mine(it) && ownedBy(it, currentUserId) }
    return SyncResult(
      processed, synced, failed, allRejected, pending + stillFailed, errors,
      blobsUploaded = blobResult.uploaded + deleteResult.deleted, blobsRemaining = blobResult.remaining + deleteResult.remaining,
    )
  }

  /** `queue.waitsForParent`: the rule lives in the shared engine so the apps cannot drift apart. */
  private suspend fun waitsForParent(record: QueueEntity, unsentInserts: Set<String>, links: JsonArray): Boolean =
    engine.callOrThrow(
      "queue.waitsForParent",
      buildJsonObject {
        put("row", record.toEngineRow(json))
        put("unsentInserts", buildJsonArray { for (id in unsentInserts) add(JsonPrimitive(id)) })
        put("links", links)
      },
    ).jsonPrimitive.content == "true"

  private sealed interface Replay {
    /** `head` is the `_observation_id` an update just wrote, when the
     *  server named it. */
    data class Done(val head: String? = null, val sent: JsonObject? = null, val photoIds: List<String> = emptyList()) : Replay
    data class Unreachable(val reason: JsonObject) : Replay
    data class Refused(val reason: JsonObject, val terminal: Boolean) : Replay
    /** A 409 from the concurrency guard: parked with the server's
     *  current version attached for the review screen. */
    data class Conflict(val reason: JsonObject, val current: kotlinx.serialization.json.JsonElement) : Replay
  }

  /**
   * Replay one row. Anything this build did not expect (a stored row
   * that no longer parses, an engine call that fails, a response that
   * does not convert) parks the row as failed with the error text, as
   * the web drain does. Not terminal, so a fix on either side lets it
   * through later.
   *
   * The one thing that escapes is the drain itself being cancelled.
   * The edit may have reached the server, so the row is left
   * 'syncing' on purpose: a later edit cannot fold into a 'syncing'
   * row (a correction folded behind an insert that already landed
   * would be lost to the server's dedupe), and the stale-claim rule in
   * `queue.chainHeads` hands it to the next drain.
   */
  private suspend fun replay(r: QueueEntity, scope: AccountScope): Replay =
    try {
      replayOnce(r, scope)
    } catch (t: Throwable) {
      // Rethrows only when this coroutine was cancelled. A
      // CancellationException from inside a call while we are still
      // active is that call failing, and is parked like any other.
      currentCoroutineContext().ensureActive()
      Replay.Refused(message("sync.unexpected", "error" to JsonPrimitive(t.message ?: t.toString())), terminal = false)
    }

  /** The cached related records of a deleted feature, down every `delete` link (a `keep` table keeps its records). */
  private suspend fun removeCascadedChildren(record: QueueEntity) {
    val links = RelatedLinks.load(db, record.collectionId)
    var parents = listOf(Triple(record.dataLayerId, record.layerKey, record.globalId))
    var depth = 0
    while (parents.isNotEmpty() && depth < 8) {
      val next = mutableListOf<Triple<String, String, String>>()
      for ((dl, key, id) in parents) {
        for (link in RelatedLinks.childrenOf(links, dl, key).filter { it.onParentDelete == "delete" }) {
          val gone = db.features().forLayerMentioning(record.collectionId, link.dataLayerId, link.childLayerKey, RelatedLinks.likeText(id)).filter { row ->
            val props = runCatching { (json.parseToJsonElement(row.featureJson) as? JsonObject)?.get("properties") as? JsonObject }.getOrNull()
            props != null && RelatedLinks.belongsTo(props, link, id)
          }.map { it.globalId }
          if (gone.isEmpty()) continue
          db.features().deleteByGlobalIds(record.collectionId, link.dataLayerId, link.childLayerKey, gone)
          gone.forEach { next += Triple(link.dataLayerId, link.childLayerKey, it) }
        }
      }
      parents = next
      depth += 1
    }
  }

  /**
   * [properties] as they may leave the phone: no placeholder may remain. A write that still names a file nobody could
   * upload (gone from the phone, or not this account's) is neither sent without the photo nor silently trimmed: it
   * fails with a plain reason, where the person sees it.
   */
  private fun resolved(properties: JsonObject): JsonObject {
    if (PendingFiles.hasAny(properties)) throw MissingFile.failure()
    return properties
  }

  private suspend fun replayOnce(r: QueueEntity, scope: AccountScope): Replay {
    val geometry = r.geometryJson?.let(json::parseToJsonElement)
    val stored = r.propertiesJson?.let { json.parseToJsonElement(it) as? JsonObject } ?: JsonObject(emptyMap())
    // An answer that is only the stand-in for a picture too big for this phone means "keep the portal's": it is left out of an
    // update so the other answers still go. A stand-in inside a repeat cannot be left out (the repeat goes whole), so that
    // write is refused.
    val properties = if (r.op == "update") JsonObject(stored.filterValues { !org.gratisgis.field.core.engine.OversizedInline.isMarker(it) }) else stored
    var head: String? = null
    var sent: JsonObject? = null
    var photoIds: List<String> = emptyList()
    // The stand-in for a picture too big for this phone is never an answer: sending it would overwrite the real picture the
    // server holds. Nothing leaves the phone; the row stays in the Outbox with this reason.
    val nothingLeft = r.op == "update" && properties.isEmpty() && stored.isNotEmpty() && geometry == null
    if ((r.op == "insert" || r.op == "update") && (nothingLeft || org.gratisgis.field.core.engine.OversizedInline.containsMarker(properties))) {
      return Replay.Refused(message("sync.sketchTooLarge"), terminal = true)
    }
    return try {
      when (r.op) {
        "insert" -> {
          // An earlier attempt may have created it with only the answer
          // lost. Look first, so a retry does not lean on the server's
          // dedupe to absorb a second create.
          // The photos that attempt took with it are on the server with the feature: they go now.
          if (r.mayHaveReachedServer && insertLanded(r)) return Replay.Done(photoIds = blobDrain.insertSentPhotoIds(r, scope))
          // Where the account may edit the record afterwards, the record goes first and its photos follow
          // ([FormPhotoFollowUp]): a slow photo must not keep the record off the server. Otherwise (add-only
          // collection, form table) the photos go up first and their descriptors replace the question's
          // answer, as the web runtime does.
          val uploaded = if (blobDrain.recordFirst(r)) UploadedPhotos(JsonObject(emptyMap()), emptyList()) else blobDrain.uploadFormPhotosTracked(r, scope)
          photoIds = uploaded.blobIds
          // Each file named in an entry's answer by a placeholder becomes its descriptor; a file still missing stops the
          // write, which fails where the person can see it, rather than going out without the photo.
          val withPhotos = resolved(PendingFiles.resolveAll(JsonObject(properties + uploaded.answers), uploaded.ofEntries))
          portal.insertFeatures(
            r.dataLayerId, r.layerKey,
            InsertFeaturesRequest(listOf(FeatureInsert(r.globalId, geometry ?: JsonNull, withPhotos))),
            dataCollectionId = r.collectionId,
          )
          sent = withPhotos
        }
        "update" -> {
          // Photos taken in the edit form go up first; each question's
          // answer becomes the descriptors already on the record plus
          // the new ones, as the web runtime sends it.
          val uploaded = blobDrain.uploadFormPhotosTracked(r, scope)
          photoIds = uploaded.blobIds
          // Each file an entry's answer names by a placeholder becomes its descriptor (a file the person took off stays
          // off); the other questions' answers join what the record has.
          val placed = PendingFiles.resolveAll(properties, uploaded.ofEntries)
          val patch = resolved(if (uploaded.answers.isEmpty()) placed else JsonObject(placed + addPhotos(r, placed, uploaded.answers)))
          sent = patch
          // Dry-run first so a conflict / schema refusal parks the
          // row without applying (mirrors portal-web offline-sync).
          portal.patchFeature(
            r.dataLayerId, r.layerKey, r.globalId, patch, geometry,
            baseObservationId = r.baseObservationId,
            checkOnly = true,
            dataCollectionId = r.collectionId,
          )
          val written = portal.patchFeature(
            r.dataLayerId, r.layerKey, r.globalId, patch, geometry,
            baseObservationId = r.baseObservationId,
            dataCollectionId = r.collectionId,
          )
          head = FeatureHeadRebase.headFromResponse(written)
        }
        "delete" -> {
          // A feature with related tables is only deleted on this phone after the details sheet warned
          // that its related records go with it, so the confirmation is sent with the delete.
          val cascade = RelatedLinks.cascadesFrom(RelatedLinks.load(db, r.collectionId), r.dataLayerId, r.layerKey).isNotEmpty()
          portal.deleteFeature(
            r.dataLayerId, r.layerKey, r.globalId,
            baseObservationId = r.baseObservationId,
            checkOnly = true,
            dataCollectionId = r.collectionId,
          )
          portal.deleteFeature(
            r.dataLayerId, r.layerKey, r.globalId,
            baseObservationId = r.baseObservationId,
            dataCollectionId = r.collectionId,
            deleteRelated = cascade,
          )
        }
        else -> return Replay.Refused(message("sync.unknownOp", "op" to JsonPrimitive(r.op)), terminal = true)
      }
      Replay.Done(head, sent, photoIds)
    } catch (e: PortalError.Conflict) {
      if (e.code == "feature-conflict" && r.op == "update" && isOwnEcho(geometry, sent ?: properties, e.current)) {
        // The PATCH committed earlier and its response was lost (a
        // timeout in poor coverage), so the head is our own write. Pass
        // it on, so this account's later edits of the feature move onto
        // it instead of parking as conflicts against our own write.
        return Replay.Done(FeatureHeadRebase.headFromResponse(e.current as? JsonObject), sent ?: properties, photoIds)
      }
      if (e.code == "feature-conflict") {
        // Somebody else's edit landed between our read and this replay.
        // Terminal: a person has to look at both versions (screen 3a).
        return Replay.Conflict(
          reason = message("sync.conflict", "serverMessage" to JsonPrimitive(e.message ?: "")),
          current = e.current ?: JsonNull,
        )
      }
      Replay.Refused(message("sync.serverRefused", "serverMessage" to JsonPrimitive(e.message ?: "")), terminal = true)
    } catch (e: PortalError) {
      val outcome = engine.callOrThrow(
        "sync.outcome",
        buildJsonObject {
          put("status", JsonPrimitive(e.status))
          put("op", JsonPrimitive(r.op))
          // An org-state 403 (read-only, suspended) retries later.
          if (e is PortalError.Auth && e.code != null) put("code", JsonPrimitive(e.code))
        },
      ).jsonPrimitive.content
      when (outcome) {
        "done" -> Replay.Done()
        "rejected" -> Replay.Refused(message("sync.serverRefused", "serverMessage" to JsonPrimitive(e.message ?: "")), terminal = true)
        else -> Replay.Refused(
          message("sync.serverRefusedWithStatus", "serverMessage" to JsonPrimitive(e.message ?: ""), "status" to JsonPrimitive(e.status)),
          terminal = false,
        )
      }
    } catch (e: IOException) {
      Replay.Unreachable(message("sync.networkUnavailableDetail", "error" to JsonPrimitive(e.message ?: e.toString())))
    }
  }

  /**
   * The feature cache is keyed by collection, not by account. When another
   * account downloaded this collection, a send from this one leaves that
   * copy alone (see [AccountScope.cacheBelongsToAnother]).
   */
  private suspend fun cacheIsAnothers(collectionId: String, scope: AccountScope): Boolean =
    scope.cacheBelongsToAnother(db.collections().get(collectionId))

  /**
   * Keep a feature this phone just created as a cached copy, the way a pull would hold it, so it
   * does not vanish from the map and the details sheet the moment its queue row is sent. A copy a
   * pull already wrote is left alone. Best effort: the feature is on the server either way.
   */
  private suspend fun cacheInserted(landed: QueueEntity, sent: JsonObject?, scope: AccountScope) {
    try {
      if (cacheIsAnothers(landed.collectionId, scope)) return
      // A record on a table has no geometry; it is kept too, so the form-only start screen can list what was sent.
      val geometry: kotlinx.serialization.json.JsonElement =
        if (landed.geometryJson == null) JsonNull else (runCatching { json.parseToJsonElement(landed.geometryJson!!) }.getOrNull() ?: return)
      if (db.features().get(landed.collectionId, landed.dataLayerId, landed.layerKey, landed.globalId) != null) return
      // The server's own copy first: it has the observation id and who created it, which the
      // next edit and the own-edit window need.
      val server = runCatching {
        InsertedCopy.firstFeature(json.parseToJsonElement(portal.getFeaturesByEntity(landed.dataLayerId, landed.layerKey, landed.globalId, landed.collectionId)))
      }.getOrNull()
      val props = sent ?: landed.propertiesJson?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() } ?: JsonObject(emptyMap())
      val feature = InsertedCopy.build(landed.globalId, geometry, props, server, scope.userId, Instant.now())
      db.features().insertAll(
        listOf(
          org.gratisgis.field.core.database.FeatureEntity(
            landed.collectionId, landed.dataLayerId, landed.layerKey, landed.globalId, feature.toString(), Instant.now().toString(),
          ),
        ),
      )
    } catch (_: Throwable) {
      currentCoroutineContext().ensureActive()
    }
  }

  /**
   * A collection that was provisioned for form capture but never downloaded keeps only what this
   * phone sent, so the copies would pile up. Drop those older than the 30 day submission log.
   * A downloaded collection is left alone: its copy is the offline data. Best effort.
   */
  private suspend fun pruneUndownloaded(collectionId: String) {
    try {
      if (db.collections().get(collectionId)?.downloadedAt != null) return
      db.features().deleteCachedBefore(collectionId, Instant.now().minus(java.time.Duration.ofDays(30)).toString())
    } catch (_: Throwable) {
      currentCoroutineContext().ensureActive()
    }
  }

  /**
   * Move the guard of what this device queued on top of `landed` to
   * the head it just wrote. Best effort: the row is already done, and
   * if this fails the worst case is a later edit parked as a conflict
   * for review, which is what happened before this step existed.
   */
  private suspend fun rebaseAfterUpdate(landed: QueueEntity, head: String?, sent: JsonObject?, scope: AccountScope) {
    try {
      val sameFeature = db.queue().forFeature(landed.collectionId, landed.dataLayerId, landed.layerKey, landed.globalId)
      val before = sameFeature.associateBy { it.id }
      for (row in head?.let { FeatureHeadRebase.rowsToRebase(landed, sameFeature, it) }.orEmpty()) {
        // A conditional UPDATE of the base column only, so a row that
        // a drain claimed or an edit folded since the read keeps its
        // content; it moves only if it is still pending / failed with
        // the base we read.
        db.queue().rebase(row.collectionId, row.id, before.getValue(row.id).baseObservationId, checkNotNull(head))
      }
      val cached = if (cacheIsAnothers(landed.collectionId, scope)) null
        else db.features().get(landed.collectionId, landed.dataLayerId, landed.layerKey, landed.globalId)
      if (cached != null) {
        val next = FeatureHeadRebase.withLandedUpdate(
          cached.featureJson,
          landed.baseObservationId,
          sent ?: landed.propertiesJson?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() },
          landed.geometryJson?.let { runCatching { json.parseToJsonElement(it) }.getOrNull() },
          head,
        )
        // Compare and set: a newer copy that a download wrote in the
        // meantime is left as it is.
        if (next != null) db.features().replaceJsonIf(cached.collectionId, cached.dataLayerId, cached.layerKey, cached.globalId, cached.featureJson, next)
      }
    } catch (_: Throwable) {
      // See above: leaving the old base is the safe failure. Only a
      // cancelled drain stops here.
      currentCoroutineContext().ensureActive()
    }
  }

  /**
   * For each question that has new photos, the answer to send: the
   * descriptors the record already has (from the queued row when it
   * names the question, otherwise from the cached copy) followed by the
   * new ones. A photo whose storage key is already there is not added
   * twice, so a retry after a lost answer does not double it.
   */
  private suspend fun addPhotos(r: QueueEntity, properties: JsonObject, uploaded: JsonObject): Map<String, kotlinx.serialization.json.JsonElement> {
    val cached = db.features().get(r.collectionId, r.dataLayerId, r.layerKey, r.globalId)
      ?.let { runCatching { json.parseToJsonElement(it.featureJson).jsonObject["properties"] as? JsonObject }.getOrNull() }
    return uploaded.mapValues { (question, added) ->
      PhotoDescriptors.merge(properties[question] ?: cached?.get(question), added)
    }
  }

  /** Whether the server already holds the feature this insert creates.
   *  A 404 (the layer or the feature is not there) reads as no; any
   *  other failure propagates and is handled like a failed send. */
  private suspend fun insertLanded(r: QueueEntity): Boolean {
    val text = try {
      portal.getFeaturesByEntity(r.dataLayerId, r.layerKey, r.globalId, r.collectionId)
    } catch (_: PortalError.NotFound) {
      return false
    }
    val features = (json.parseToJsonElement(text) as? JsonObject)?.get("features") as? kotlinx.serialization.json.JsonArray
    return !features.isNullOrEmpty()
  }

  private suspend fun isOwnEcho(
    geometry: kotlinx.serialization.json.JsonElement?,
    properties: JsonObject,
    current: kotlinx.serialization.json.JsonElement?,
  ): Boolean {
    if (current == null || current is JsonNull) return false
    return engine.callOrThrow(
      "sync.isOwnEditEcho",
      buildJsonObject {
        put(
          "edit",
          buildJsonObject {
            put("op", JsonPrimitive("update"))
            put("geometry", geometry ?: JsonNull)
            put("properties", properties)
          },
        )
        put("current", current)
      },
    ).jsonPrimitive.content.toBoolean()
  }

  private fun message(code: String, vararg params: Pair<String, JsonPrimitive>): JsonObject = buildJsonObject {
    put("code", JsonPrimitive(code))
    if (params.isNotEmpty()) put("params", buildJsonObject { for ((k, v) in params) put(k, v) })
  }

  private suspend fun ownedBy(row: QueueEntity, userId: String): Boolean =
    engine.callOrThrow(
      "queue.isOwnedBy",
      buildJsonObject {
        put("row", buildJsonObject { row.ownerUserId?.let { put("ownerUserId", JsonPrimitive(it)) } })
        put("currentUserId", JsonPrimitive(userId))
      },
    ).jsonPrimitive.content.toBoolean()
}
