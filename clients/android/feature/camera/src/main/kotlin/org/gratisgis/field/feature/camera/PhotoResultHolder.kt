// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.flow.updateAndGet

/**
 * Where the camera leaves the photos it took, keyed by form question.
 *
 * The form's photo question never talks to the camera. It calls
 * `onTakePhoto(questionKey)`, and renders the blob ids this holder has
 * for that key (`:app` passes them in as plain parameters, because
 * `:feature:forms` does not depend on `:feature:camera`). A blob id is
 * the id of a row in the `blob` table; the bytes are in app-private
 * storage, never in the gallery.
 *
 * The holder is process memory only. The blob rows are durable, so a
 * killed process loses just the link between a question and its photos;
 * the form's draft keeps the ids as the question's answer.
 */
interface PhotoResultHolder {
  /** Every question key with the blob ids taken for it, oldest first. */
  val photos: StateFlow<Map<String, List<String>>>

  /** Append one photo to a question. Adding the same id twice is a no-op. */
  fun add(questionKey: String, blobId: String)

  /** Drop one photo from a question (the camera's delete, or the form's remove). */
  fun remove(questionKey: String, blobId: String)

  /** Replace a question's photos, for example when a saved draft is reopened. */
  fun set(questionKey: String, blobIds: List<String>)

  /** Forget a question once the form has been saved or abandoned. */
  fun clear(questionKey: String)

  /**
   * The form of this record is open: photos asked for by it, and only it, go into the list. The [resolver] is the open
   * form's answer to [resolve] (where a finished clip's question is NOW: an entry before it may have been removed since
   * the recording began, so the key it was made with can name another entry by then). It is set in the same step as the
   * form being open, so no clip is ever resolved against an open form that has no resolver yet.
   */
  fun openRecord(recordKey: String, resolver: ClipResolver? = null)

  /**
   * That form closed. Nothing changes when another record's form is the open one by now. With [generation] it closes only
   * that opening of the record, in one step: a form that was reopened since is left open.
   */
  fun closeRecord(recordKey: String, generation: Long? = null)

  /**
   * Which opening of this record's form is the latest: it goes up each time [openRecord] is called for the record. A form
   * remembers the number it was opened with, so a delayed save or close of an older form can tell the record was reopened.
   */
  fun generation(recordKey: String): Long

  /** The opening of this record's form that is open now, or null when no form of this record is open. */
  fun openGeneration(recordKey: String): Long?

  /**
   * Wait until the opening [generation] of this record is no longer the open one (it closed, or the record was reopened),
   * for at most [timeoutMs]. False when the time ran out first.
   */
  suspend fun awaitOpeningChange(recordKey: String, generation: Long, timeoutMs: Long): Boolean

  /** A file that [addIfOpen] put into the holder for a form of this record, and which opening of it was open then. */
  data class Arrival(val generation: Long, val questionKey: String, val blobId: String)

  /**
   * Take the files that arrived for the opening [generation] of this record. A form being torn down uses them for its last
   * draft, or hands them to the form that reopened the record, so they are never lost between the two.
   */
  fun drainArrived(recordKey: String, generation: Long): List<Arrival>

  /**
   * Append a photo to a question, but only while the form of [recordKey] is the one open: every record shares its
   * question keys, so a photo that finishes saving after its form closed must never reach another record's form.
   * Also refused for a shot that the OPEN form gave up on in [awaitShots], because that form has gone on without it. A
   * form that reopens the record later takes it. False when it was not added.
   */
  fun addIfOpen(shot: Long, recordKey: String, questionKey: String, blobId: String): Boolean

  /**
   * Run [block] while no form of this record changes who is open, the resolver, or the entries (and the files held for
   * their answers). Only short, non-suspending work belongs in it. A form's removal of an entry and [AudioDelivery]'s
   * resolve-and-add both run in it, so a clip is never added between the form's new entries and its remapped files.
   */
  fun <T> locked(block: () -> T): T = block()

  /** Where [target]'s question is now in the open form of its record: the key it was made with when there is no such form or resolver. */
  fun resolve(target: PhotoTarget): ClipPath = ClipPath.At(target.questionKey)

  /** A shot for this record's form has started (the shutter was pressed). Every start is paired with an end of the same shot. */
  fun shotStarted(recordKey: String): Long

  /** That shot is over: its photo reached the list, or it failed. */
  fun shotEnded(recordKey: String, shot: Long)

  /** How many shots of this record are still being captured or saved. */
  fun pendingShots(recordKey: String): Int

  /**
   * Wait until no shot of this record is pending, for at most [timeoutMs]. True when none is pending. The form calls
   * this before it submits or closes, so a photo just taken arrives in an open form.
   */
  suspend fun awaitShots(recordKey: String, timeoutMs: Long): Boolean
}

/** Where a finished clip's question is now. */
sealed interface ClipPath {
  /** The question is at this key now. */
  data class At(val questionKey: String) : ClipPath

  /** Its entry was removed: the clip has nowhere to go. */
  data object Gone : ClipPath

  /** The entry cannot be told apart from another one: nothing is decided, the file stays. */
  data object Unproven : ClipPath
}

/** What an open form answers to [PhotoResultHolder.resolve]. */
fun interface ClipResolver {
  fun resolve(target: PhotoTarget): ClipPath
}

/** The holder `:app` keeps for the process. */
class InMemoryPhotoResultHolder : PhotoResultHolder {
  private val state = MutableStateFlow<Map<String, List<String>>>(emptyMap())

  override val photos: StateFlow<Map<String, List<String>>> = state.asStateFlow()

  override fun add(questionKey: String, blobId: String) {
    state.update { all ->
      val current = all[questionKey].orEmpty()
      if (blobId in current) all else all + (questionKey to current + blobId)
    }
  }

  override fun remove(questionKey: String, blobId: String) {
    state.update { all ->
      val current = all[questionKey] ?: return@update all
      val next = current - blobId
      if (next.isEmpty()) all - questionKey else all + (questionKey to next)
    }
  }

  override fun set(questionKey: String, blobIds: List<String>) {
    state.update { all ->
      if (blobIds.isEmpty()) all - questionKey else all + (questionKey to blobIds.distinct())
    }
  }

  override fun clear(questionKey: String) {
    state.update { it - questionKey }
  }

  private data class Open(val record: String, val generation: Long)

  private val opened = MutableStateFlow<Open?>(null)
  private val generations = java.util.concurrent.ConcurrentHashMap<String, Long>()
  private val arrivals = java.util.concurrent.ConcurrentHashMap<String, MutableList<PhotoResultHolder.Arrival>>()

  private val lock = Any()

  override fun <T> locked(block: () -> T): T = synchronized(lock) { block() }

  override fun openRecord(recordKey: String, resolver: ClipResolver?) {
    synchronized(lock) {
      val generation = generations.merge(recordKey, 1L) { a, b -> a + b }!!
      if (resolver != null) resolvers[recordKey] = generation to resolver else resolvers.remove(recordKey)
      opened.value = Open(recordKey, generation)
    }
  }

  override fun closeRecord(recordKey: String, generation: Long?) {
    synchronized(lock) {
      val closed = opened.updateAndGet { if (it?.record == recordKey && (generation == null || it.generation == generation)) null else it }
      if (closed == null) {
        arrivals.remove(recordKey)
        resolvers.remove(recordKey)
      }
    }
  }

  private val resolvers = java.util.concurrent.ConcurrentHashMap<String, Pair<Long, ClipResolver>>()

  override fun resolve(target: PhotoTarget): ClipPath {
    synchronized(lock) {
      val open = opened.value
      if (open == null || open.record != target.recordKey) return ClipPath.At(target.questionKey)
      val mine = resolvers[target.recordKey]?.takeIf { it.first == open.generation }
      // An open form that registered no resolver (a photo screen, a test) leaves the key as it is.
      return mine?.second?.resolve(target) ?: ClipPath.At(target.questionKey)
    }
  }

  override fun generation(recordKey: String): Long = generations[recordKey] ?: 0L

  override fun openGeneration(recordKey: String): Long? = opened.value?.takeIf { it.record == recordKey }?.generation

  // The block answers true itself: the value that ends the wait is null when the form simply closed, which is not a timeout.
  override suspend fun awaitOpeningChange(recordKey: String, generation: Long, timeoutMs: Long): Boolean =
    kotlinx.coroutines.withTimeoutOrNull(timeoutMs) { opened.first { it?.record != recordKey || it.generation != generation }; true } == true

  override fun drainArrived(recordKey: String, generation: Long): List<PhotoResultHolder.Arrival> {
    val all = arrivals[recordKey] ?: return emptyList()
    synchronized(all) {
      val mine = all.filter { it.generation == generation }
      all.removeAll(mine.toSet())
      return mine
    }
  }

  override fun addIfOpen(shot: Long, recordKey: String, questionKey: String, blobId: String): Boolean {
    val now = opened.value
    if (now == null || now.record != recordKey || abandoned[shot] == now.generation) return false
    add(questionKey, blobId)
    arrivals.getOrPut(recordKey) { java.util.Collections.synchronizedList(mutableListOf()) }.add(PhotoResultHolder.Arrival(now.generation, questionKey, blobId))
    return true
  }

  private val pending = MutableStateFlow<Map<String, Set<Long>>>(emptyMap())
  /** Shot to the opening of the form that gave up on it: only that opening refuses it. */
  private val abandoned = java.util.concurrent.ConcurrentHashMap<Long, Long>()
  private val nextShot = java.util.concurrent.atomic.AtomicLong(1)

  override fun shotStarted(recordKey: String): Long {
    val shot = nextShot.getAndIncrement()
    pending.update { it + (recordKey to (it[recordKey].orEmpty() + shot)) }
    return shot
  }

  override fun shotEnded(recordKey: String, shot: Long) {
    abandoned.remove(shot)
    pending.update { all ->
      val left = all[recordKey].orEmpty() - shot
      if (left.isEmpty()) all - recordKey else all + (recordKey to left)
    }
  }

  override fun pendingShots(recordKey: String): Int = pending.value[recordKey]?.size ?: 0

  override suspend fun awaitShots(recordKey: String, timeoutMs: Long): Boolean {
    val done = kotlinx.coroutines.withTimeoutOrNull(timeoutMs) { pending.first { it[recordKey].isNullOrEmpty() } } != null
    // The form goes on without the shots still running: they are sealed, so none of them is added once the record
    // has been sent, and each is removed and the person told instead.
    // Only the opening of the form that waited gives up: a form that reopens the record takes these shots.
    val opening = openGeneration(recordKey)
    if (!done && opening != null) pending.value[recordKey].orEmpty().forEach { abandoned[it] = opening }
    return done
  }
}

/**
 * The holder key (and `PhotoTarget.questionKey`) for a layer's own
 * attachments, the photos that belong to the record and not to a form
 * question. Such blobs are stored with a null `fieldKey`.
 */
const val LAYER_ATTACHMENTS_KEY = "_attachments"

/**
 * Which feature and question a camera session takes photos for. The
 * form creates the feature's `globalId` when it opens, so the photos
 * can be stored before the feature exists on the server.
 */
data class PhotoTarget(
  val collectionId: String,
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
  /** The form question key; also the `fieldKey` stored on each blob. */
  val questionKey: String,
  /** Burn time, accuracy and coordinates into the picture (the layer asks for it). */
  val stamp: Boolean = false,
  /** The most photos this question may hold, or null for no cap. */
  val maxPhotos: Int? = null,
  /**
   * For a question inside a repeating group's entry: how many entries each group on its path held when this target was
   * made, by group path. A clip that arrives after the form closed is only put into an entry if the count is the same,
   * because an index alone can point at the wrong entry once another has been removed.
   */
  val entryCounts: Map<String, Int> = emptyMap(),
  /**
   * For the same question: the id of the entry on each group of its path, by group path as it was when this target was
   * made (see `EntryIds`). A late clip finds its entry again by id, wherever the entry is by then.
   */
  val entryKeys: Map<String, String> = emptyMap(),
  /**
   * The lineage token of the entry ids [entryKeys] came from (see `EntryIds.newLineage`). A form or stored draft whose ids
   * have the same token can say the entry was removed; one with another token, or none, can not.
   */
  val entryLineage: String? = null,
) {
  /** Names the record the photo is for, to tell its form from another record's that shares the question. */
  val recordKey: String get() = recordKey(collectionId, dataLayerId, layerKey, globalId)

  companion object {
    fun recordKey(collectionId: String, dataLayerId: String, layerKey: String, globalId: String) =
      "$collectionId/$dataLayerId/$layerKey/$globalId"
  }
}

/** Test seam: a hook run at the start of each camera save, to hold a save open. Null in the app. */
object CameraTestHooks {
  @Volatile var beforeSave: (suspend () -> Unit)? = null
}

/**
 * Opens the camera for a question. `:app` implements it by pushing the
 * camera destination; the photos come back through [PhotoResultHolder].
 */
fun interface CameraLauncher {
  fun launch(target: PhotoTarget)
}
