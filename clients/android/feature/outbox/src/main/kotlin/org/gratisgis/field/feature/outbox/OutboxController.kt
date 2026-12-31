// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.outbox

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withContext
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.SubmissionEntity
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.feature.sync.ConflictReapplier
import org.gratisgis.field.feature.sync.ConflictReapplyPlan
import org.gratisgis.field.feature.sync.DrainAll
import org.gratisgis.field.feature.sync.DrainContext
import org.gratisgis.field.feature.sync.ReapplyOutcome
import org.gratisgis.field.feature.sync.lostQuestions

/**
 * What the Outbox needs from the app. The application implements it
 * (it owns the database, the signed-in account and the portal client);
 * the screen never reaches for them itself.
 */
/** The host name of an earlier address and how many unsent items are still filed under it. */
data class FiledUnderAnotherAddress(val host: String, val items: Int)

interface OutboxEnvironment {
  val db: FieldDatabase

  /** The signed-in account on the connected portal, or null. Only its rows are shown and sent. */
  fun accountScope(): AccountScope?

  /** The pieces a drain needs, or null when signed out or no portal is known. */
  suspend fun drainContext(): DrainContext?

  /**
   * Called after a row was thrown away, so whatever else hangs off it
   * (a photo's file on disk and its upload row, from the camera work)
   * goes with it. The default does nothing.
   */
  suspend fun onDiscarded(row: QueueEntity) {}

  /** Throw away a photo's row and its file. The app uses its blob store; the default removes both directly. */
  suspend fun deletePhoto(blobId: String) {
    val row = db.blobs().get(blobId) ?: return
    db.blobs().delete(blobId)
    runCatching { java.io.File(row.filePath).delete() }
  }

  /**
   * The ids of the queued [rows] the drain holds back until their parent insert has been sent, so the
   * Outbox can say so. The default holds none.
   */
  suspend fun rowsWaitingForParent(rows: List<QueueEntity>): Set<String> = emptySet()

  /** The "how records are sent" setting (see SendMode), so the Outbox can say when it will send. The default is right away. */
  fun observeSendMinutes(): Flow<Int> = kotlinx.coroutines.flow.flowOf(0)

  /** Whether the device has a connection, so Send all can say why it is off. The default says yes. */
  fun observeOnline(): Flow<Boolean> = kotlinx.coroutines.flow.flowOf(true)

  /** Where saved copies of unsent records are written before they are shared. The default is the system temp folder. */
  val rescueDir: java.io.File get() = java.io.File(System.getProperty("java.io.tmpdir") ?: ".", "gratisgis-rescue")

  /** Unsent work the person chose to leave under an earlier address of this portal, for a quiet line. The default has none. */
  suspend fun filedUnderAnotherAddress(): FiledUnderAnotherAddress? = null

  /** Ask again about that work: the app looks, and offers to send it here if the current address accepts it. */
  suspend fun reviewFiledUnderAnotherAddress() {}

  /** Records whose unfinished edit exists in two versions, one made at an earlier address. Both are kept; the default has none. */
  suspend fun otherVersionKept(): FiledUnderAnotherAddress? = null

  /**
   * Open the other version of those records instead (the two trade places; doing it again trades back). Returns how many were left
   * alone because an edit screen has them open; the Outbox tells the person to close it first.
   */
  suspend fun switchToOtherVersion(): Int = 0

  /** Hand the saved copies to the system share sheet (nothing else: no cloud picker, no schedule). The default does nothing. */
  fun shareRescueFiles(files: List<java.io.File>) {}
}

/** How many photos of this account are still on the device: waiting to upload, or refused and waiting for a person. */
fun OutboxEnvironment.observePhotos(): Flow<Int> =
  db.blobs().observeEvery().map { all ->
    val scope = accountScope()
    if (scope == null) 0 else all.count { scope.ownsBlob(it) }
  }

/** When each of this account's photos still on the device was taken, to tell whether anything has been stuck a while. */
fun OutboxEnvironment.observePhotoTimes(): Flow<List<String>> =
  db.blobs().observeEvery().map { all ->
    val scope = accountScope()
    // A photo in a draft that is still open is not unsent work.
    if (scope == null) emptyList() else all.filter { scope.ownsBlob(it) && it.state != BlobStates.HELD }.map { it.capturedAt }
  }

/**
 * A file taken for an entry of a repeating group whose place in the record is gone (the person kept the other version
 * after a conflict, or the entry left the record some other way). It is never sent and never deleted on its own.
 */
fun isStrandedEntryFile(b: BlobEntity): Boolean =
  BlobStates.isStranded(b.state, b.failureJson)

/** The photos the portal refused, and the entry files with no place left in their record: only a person can deal with them. */
fun OutboxEnvironment.observeRefusedPhotos(): Flow<List<BlobEntity>> =
  db.blobs().observeEvery().map { all ->
    val scope = accountScope()
    if (scope == null) emptyList() else all.filter { scope.ownsBlob(it) && (it.state == BlobStates.REJECTED || isStrandedEntryFile(it)) }
  }

/** The account's queued rows, in display order. Re-emits on every change to the queue. */
fun OutboxEnvironment.observeRows(): Flow<List<OutboxRow>> =
  db.queue().observeAll().map { all ->
    val scope = accountScope()
    if (scope == null) {
      emptyList()
    } else {
      val mine = all.filter { scope.ownsQueueRow(it) }
      val titles = mine.mapNotNull { q ->
        val layer = runCatching { db.layers().get(q.collectionId, q.dataLayerId, q.layerKey) }.getOrNull()
        val stored = if (q.op == "insert") null else runCatching { db.features().get(q.collectionId, q.dataLayerId, q.layerKey, q.globalId) }.getOrNull()
        OutboxModel.titleOf(q, layer?.fieldsJson, stored?.featureJson)?.let { q.id to it }
      }.toMap()
      OutboxModel.rows(mine, runCatching { rowsWaitingForParent(mine) }.getOrDefault(emptySet()), titles)
    }
  }

/** How many rows are not yet sent, and records whose photos still wait, for the badge and the sign-out warning. */
fun OutboxEnvironment.observeBadge(): Flow<Int> =
  kotlinx.coroutines.flow.combine(observeRows(), db.queue().observeAll(), db.blobs().observeEvery()) { rows, queue, blobs ->
    // A record that was sent while its photos still wait counts as one more item.
    OutboxModel.summary(rows).total + org.gratisgis.field.core.database.PhotosWaiting.items(accountScope(), queue, blobs)
  }

/** Unsent edits per collection id, for the cards on the Collections screen. */
fun OutboxEnvironment.observeByCollection(): Flow<Map<String, CollectionOutbox>> = observeRows().map { OutboxModel.byCollection(it) }

/** A one-line result the screen shows under the summary. */
sealed interface OutboxNotice {
  data object SignedOut : OutboxNotice
  data class Synced(val sent: Int, val waiting: Int, val parked: Int) : OutboxNotice
  data object Reapplied : OutboxNotice
  data object StillInConflict : OutboxNotice
  /** A re-apply could not read the portal's current version of the record: the record was not changed. */
  data object LiveRecordUnreadable : OutboxNotice
  /** The write holds a picture too big for this phone and was not sent. */
  data object StandInHeld : OutboxNotice
  data class Problem(val text: String) : OutboxNotice
}

/** A re-apply waiting for the person's yes, with both versions to look at. */
data class ReapplyPrompt(val row: OutboxRow, val plan: ConflictReapplyPlan)

data class OutboxUiState(
  val busy: Boolean = false,
  val notice: OutboxNotice? = null,
  /** The row whose Discard was tapped once; the second tap throws it away. */
  val armedDiscard: String? = null,
  val reapply: ReapplyPrompt? = null,
  /** "Send without the missing file" was tapped: the questions that lose their file, until the person confirms. */
  val askSendWithout: SendWithoutAsk? = null,
)

data class SendWithoutAsk(val row: OutboxRow, val questions: List<String>)

/** The Outbox's actions. UI state is a flow; each action is a suspend function the screen launches. */
class OutboxController(private val env: OutboxEnvironment) {
  private val _state = MutableStateFlow(OutboxUiState())
  val state: StateFlow<OutboxUiState> = _state

  /** Send what is waiting now, ignoring the retry backoff (the person asked). */
  suspend fun syncNow() {
    _state.update { it.copy(busy = true, notice = null, armedDiscard = null) }
    try {
      val ctx = env.drainContext()
      if (ctx == null) {
        _state.update { it.copy(notice = OutboxNotice.SignedOut) }
        return
      }
      val r = DrainAll.run(ctx, manual = true)
      _state.update { it.copy(notice = OutboxNotice.Synced(r.synced, r.remaining, r.rejected)) }
    } catch (e: CancellationException) {
      throw e
    } catch (t: Throwable) {
      problem(t)
    } finally {
      _state.update { it.copy(busy = false) }
    }
  }

  /**
   * Save what has not been sent to files a person can hand to someone else when sending will not work: one zip
   * per collection, records as plain JSON and photos as files, then the share sheet. Only this account's rows.
   */
  suspend fun saveRescue(now: java.time.Instant = java.time.Instant.now()) {
    _state.update { it.copy(busy = true, notice = null, armedDiscard = null) }
    try {
      val scope = env.accountScope()
      if (scope == null) {
        _state.update { it.copy(notice = OutboxNotice.SignedOut) }
        return
      }
      val rows = env.db.queue().observeAll().first().filter { scope.ownsQueueRow(it) && OutboxModel.statusOf(it) != null }
      val blobs = env.db.blobs().all().filter { scope.ownsBlob(it) && it.state != BlobStates.HELD }
      val dir = env.rescueDir.apply { mkdirs() }
      // Old copies of this folder hold other people's records: never keep more than the one being made.
      dir.listFiles()?.forEach { runCatching { it.delete() } }
      val ids = (rows.map { it.collectionId } + blobs.map { it.collectionId }).distinct()
      val usedNames = mutableSetOf<String>()
      val made = withContext(Dispatchers.IO) {
        ids.map { id ->
          val title = RescueFile.titleFor(env.db.collections().get(id)?.title)
          val input = RescueInput(id, title, scope.userId, now, rows.filter { it.collectionId == id }, blobs.filter { it.collectionId == id })
          val file = java.io.File(dir, RescueFile.uniqueName(RescueFile.fileName(title, scope.userId, now).let { name -> if (ids.size > 1) name.removeSuffix(".zip") + "-" + id.take(6) + ".zip" else name }, usedNames))
          file.outputStream().use { RescueFile.write(input, it) }
          file
        }
      }
      if (made.isNotEmpty()) env.shareRescueFiles(made)
    } catch (e: CancellationException) {
      throw e
    } catch (t: Throwable) {
      problem(t)
    } finally {
      _state.update { it.copy(busy = false) }
    }
  }

  /** Put a failed or refused row back in line. The background drain picks it up. */
  suspend fun retry(row: OutboxRow) {
    _state.update { it.copy(armedDiscard = null, notice = null) }
    try {
      if (!owned(row)) return
      env.db.queue().requeue(row.collectionId, row.id)
    } catch (e: CancellationException) {
      throw e
    } catch (t: Throwable) {
      problem(t)
    }
  }

  /** First tap: say which questions lose their file and wait for a yes. */
  suspend fun askSendWithoutMissing(row: OutboxRow) {
    _state.update { it.copy(armedDiscard = null, notice = null) }
    val scope = env.accountScope() ?: return
    if (!owned(row)) return
    val lost = org.gratisgis.field.feature.sync.MissingFile.lostQuestions(env.db, row.entity, scope)
    _state.update { it.copy(askSendWithout = SendWithoutAsk(row, lost)) }
  }

  fun dismissSendWithout() = _state.update { it.copy(askSendWithout = null) }

  /** A write that names a file this phone no longer has: take that file out of it and send the rest. */
  suspend fun sendWithoutMissing(row: OutboxRow) {
    _state.update { it.copy(armedDiscard = null, notice = null, askSendWithout = null) }
    try {
      val scope = env.accountScope() ?: return
      if (!owned(row)) return
      org.gratisgis.field.feature.sync.MissingFile.sendWithout(env.db, row.entity, scope)
    } catch (e: CancellationException) {
      throw e
    } catch (t: Throwable) {
      problem(t)
    }
  }

  /**
   * Discard asks twice: the first tap arms the row, the second throws
   * it away. Returns true when the row was discarded.
   */
  suspend fun discardTapped(row: OutboxRow): Boolean {
    if (_state.value.armedDiscard != row.id) {
      _state.update { it.copy(armedDiscard = row.id, notice = null) }
      return false
    }
    _state.update { it.copy(armedDiscard = null) }
    try {
      if (!owned(row)) return false
      // Re-read: only a row that is still there and still refused goes.
      val current = env.db.queue().get(row.collectionId, row.id) ?: return false
      if (current.syncStatus != "rejected") return false
      if (env.db.queue().deleteUnlessSending(current.collectionId, current.id) == 1) {
        // The recent list must not say a thrown-away record was sent.
        env.db.submissions().delete(SubmissionEntity.idOf(current.collectionId, current.dataLayerId, current.layerKey, current.globalId))
        env.onDiscarded(current)
        return true
      }
    } catch (e: CancellationException) {
      throw e
    } catch (t: Throwable) {
      problem(t)
    }
    return false
  }

  /** Put a refused photo back in line; the background drain picks it up. */
  suspend fun retryPhoto(blob: BlobEntity) {
    _state.update { it.copy(armedDiscard = null, notice = null) }
    try {
      if (!ownedPhoto(blob)) return
      val current = env.db.blobs().get(blob.id) ?: return
      if (current.state != BlobStates.REJECTED) return
      env.db.blobs().upsert(current.copy(state = BlobStates.PENDING, retryCount = 0, lastAttemptAt = null, failureJson = null))
    } catch (e: CancellationException) {
      throw e
    } catch (t: Throwable) {
      problem(t)
    }
  }

  /**
   * Save a copy of a stranded file off the phone (the system share sheet) before the person decides about it. The file
   * stays where it is.
   */
  suspend fun keepCopy(blob: BlobEntity) {
    try {
      if (!ownedPhoto(blob)) return
      val current = env.db.blobs().get(blob.id) ?: return
      val source = java.io.File(current.filePath)
      if (!source.isFile) return
      val dir = env.rescueDir.apply { mkdirs() }
      val zip = java.io.File(dir, "file-" + current.id.take(8) + ".zip")
      withContext(Dispatchers.IO) {
        java.util.zip.ZipOutputStream(zip.outputStream()).use { out ->
          out.putNextEntry(java.util.zip.ZipEntry(current.fileName.ifBlank { source.name }))
          source.inputStream().use { it.copyTo(out) }
          out.closeEntry()
        }
      }
      env.shareRescueFiles(listOf(zip))
    } catch (e: CancellationException) {
      throw e
    } catch (t: Throwable) {
      problem(t)
    }
  }

  /** Discarding a refused photo asks twice, like a refused row. Returns true when it was thrown away. */
  suspend fun discardPhotoTapped(blob: BlobEntity): Boolean {
    if (_state.value.armedDiscard != blob.id) {
      _state.update { it.copy(armedDiscard = blob.id, notice = null) }
      return false
    }
    _state.update { it.copy(armedDiscard = null) }
    try {
      if (!ownedPhoto(blob)) return false
      val current = env.db.blobs().get(blob.id) ?: return false
      if (current.state != BlobStates.REJECTED && !isStrandedEntryFile(current)) return false
      env.deletePhoto(current.id)
      return true
    } catch (e: CancellationException) {
      throw e
    } catch (t: Throwable) {
      problem(t)
    }
    return false
  }

  /** Work out what a re-apply would write and show it with both versions. */
  suspend fun prepareReapply(row: OutboxRow) {
    _state.update { it.copy(busy = true, notice = null, armedDiscard = null, reapply = null) }
    try {
      val ctx = env.drainContext()
      if (ctx == null || !owned(row)) {
        _state.update { it.copy(notice = OutboxNotice.SignedOut) }
        return
      }
      val plan = ConflictReapplier(ctx.db, ctx.portal).plan(row.entity)
      if (plan is ConflictReapplyPlan.Unavailable) {
        _state.update { it.copy(notice = OutboxNotice.Problem(plan.reason)) }
      } else {
        _state.update { it.copy(reapply = ReapplyPrompt(row, plan)) }
      }
    } catch (e: CancellationException) {
      throw e
    } catch (t: Throwable) {
      problem(t)
    } finally {
      _state.update { it.copy(busy = false) }
    }
  }

  fun dismissReapply() {
    _state.update { it.copy(reapply = null) }
  }

  suspend fun confirmReapply() {
    val prompt = _state.value.reapply ?: return
    _state.update { it.copy(busy = true, reapply = null, notice = null) }
    try {
      val ctx = env.drainContext()
      if (ctx == null || !owned(prompt.row)) {
        _state.update { it.copy(notice = OutboxNotice.SignedOut) }
        return
      }
      val outcome = ConflictReapplier(ctx.db, ctx.portal, ctx.engine, ctx.blobs, ctx.scope, ctx.sessionMatches).apply(prompt.row.entity, prompt.plan)
      _state.update {
        it.copy(notice = if (outcome == ReapplyOutcome.Cleared) OutboxNotice.Reapplied else OutboxNotice.StillInConflict)
      }
    } catch (e: CancellationException) {
      throw e
    } catch (e: org.gratisgis.field.feature.sync.LiveRecordUnreadable) {
      _state.update { it.copy(notice = OutboxNotice.LiveRecordUnreadable) }
    } catch (e: org.gratisgis.field.feature.sync.StandInNotSent) {
      _state.update { it.copy(notice = OutboxNotice.StandInHeld) }
    } catch (t: Throwable) {
      problem(t)
    } finally {
      _state.update { it.copy(busy = false) }
    }
  }

  /** Only the signed-in account may act on its own rows. */
  private fun owned(row: OutboxRow): Boolean = env.accountScope()?.ownsQueueRow(row.entity) == true

  private fun ownedPhoto(blob: BlobEntity): Boolean = env.accountScope()?.ownsBlob(blob) == true

  private fun problem(t: Throwable) {
    _state.update { it.copy(notice = OutboxNotice.Problem(t.message ?: t.toString())) }
  }
}
