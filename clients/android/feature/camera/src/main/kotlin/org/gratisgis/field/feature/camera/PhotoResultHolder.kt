// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update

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

  /** The form of this record is open: photos asked for by it, and only it, go into the list. */
  fun openRecord(recordKey: String)

  /** That form closed. Nothing changes when another record's form is the open one by now. */
  fun closeRecord(recordKey: String)

  /**
   * Append a photo to a question, but only while the form of [recordKey] is the one open: every record shares its
   * question keys, so a photo that finishes saving after its form closed must never reach another record's form.
   * False when it was not added.
   */
  fun addIfOpen(recordKey: String, questionKey: String, blobId: String): Boolean

  /** A shot for this record's form has started (the shutter was pressed). Every start is paired with an end. */
  fun shotStarted(recordKey: String)

  /** That shot is over: its photo reached the list, or it failed. */
  fun shotEnded(recordKey: String)

  /** How many shots of this record are still being captured or saved. */
  fun pendingShots(recordKey: String): Int

  /**
   * Wait until no shot of this record is pending, for at most [timeoutMs]. True when none is pending. The form calls
   * this before it submits or closes, so a photo just taken arrives in an open form.
   */
  suspend fun awaitShots(recordKey: String, timeoutMs: Long): Boolean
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

  @Volatile private var open: String? = null

  override fun openRecord(recordKey: String) {
    open = recordKey
  }

  override fun closeRecord(recordKey: String) {
    if (open == recordKey) open = null
  }

  override fun addIfOpen(recordKey: String, questionKey: String, blobId: String): Boolean {
    if (open != recordKey) return false
    add(questionKey, blobId)
    return true
  }

  private val pending = MutableStateFlow<Map<String, Int>>(emptyMap())

  override fun shotStarted(recordKey: String) {
    pending.update { it + (recordKey to (it[recordKey] ?: 0) + 1) }
  }

  override fun shotEnded(recordKey: String) {
    pending.update { all ->
      val n = (all[recordKey] ?: 0) - 1
      if (n <= 0) all - recordKey else all + (recordKey to n)
    }
  }

  override fun pendingShots(recordKey: String): Int = pending.value[recordKey] ?: 0

  override suspend fun awaitShots(recordKey: String, timeoutMs: Long): Boolean =
    kotlinx.coroutines.withTimeoutOrNull(timeoutMs) { pending.first { (it[recordKey] ?: 0) == 0 } } != null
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
