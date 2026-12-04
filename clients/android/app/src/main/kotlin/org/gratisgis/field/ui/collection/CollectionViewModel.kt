// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.collection

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.DraftEntity
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.core.network.ItemSummary
import org.gratisgis.field.feature.sync.DownloadProgress
import org.gratisgis.field.feature.offline.CollectionRemoval
import org.gratisgis.field.feature.offline.OfflineJob
import org.gratisgis.field.feature.offline.RemovalPreview

data class CollectionState(
  val collection: ItemSummary,
  val busy: Boolean = false,
  val layers: List<LayerEntity> = emptyList(),
  val featureCount: Int = 0,
  val downloadedAt: String? = null,
  val progress: DownloadProgress? = null,
  val drafts: List<DraftEntity> = emptyList(),
  val error: String? = null,
  /** A draft the person asked to discard, with how many photos go with it, waiting on the confirmation. */
  val discardAsk: DiscardAsk? = null,
  val removeAsk: RemoveAsk? = null,
)

data class DiscardAsk(val draft: DraftEntity, val photos: Int)

/**
 * Taking the collection off the device, waiting on the person. [final] is the second step, asked only
 * when work that was never sent would be lost.
 */
data class RemoveAsk(val preview: RemovalPreview, val final: Boolean = false)

/**
 * One collection's page: take it offline (or refresh the copy) and the
 * drafts started on it. Placing and submitting features is the map's job;
 * the queue is the Outbox's.
 */
class CollectionViewModel(application: Application, collection: ItemSummary) : AndroidViewModel(application) {

  private val app get() = getApplication<Application>() as FieldApplication

  private val _state = MutableStateFlow(CollectionState(collection))
  val state: StateFlow<CollectionState> = _state

  init {
    refresh()
    // A download is a job of the application, shared with the Offline areas screen, so the two
    // can never fetch the same collection at once. This page shows it and reloads when it ends.
    val id = collection.id
    viewModelScope.launch {
      var wasRunning = false
      app.offlineJobs.jobs.collect { all ->
        val job = all[id]
        val running = job?.running == true
        _state.update {
          it.copy(
            busy = running,
            progress = if (running) job?.progress else null,
            error = if (!running && job?.error != null) job.error else it.error,
          )
        }
        if (wasRunning && !running) refresh()
        wasRunning = running
      }
    }
  }

  fun refresh() {
    viewModelScope.launch {
      val id = _state.value.collection.id
      val scope = app.accountScope()
      val stored = app.db.collections().get(id)
      // The cached copy and the work on it are shown only to the account
      // they belong to on this portal. Another account's copy reads as
      // not downloaded; downloading replaces it.
      val own = scope != null && stored != null && scope.ownsCollection(stored)
      _state.update {
        it.copy(
          layers = if (own) app.db.layers().forCollection(id) else emptyList(),
          featureCount = if (own) app.db.features().countForCollection(id) else 0,
          downloadedAt = if (own) stored?.downloadedAt else null,
          // A draft with no place cannot be resumed; none is listed.
          drafts = if (scope == null) emptyList()
          else app.db.drafts().forCollection(id).filter { d -> scope.ownsDraft(d) && d.geometryJson != null },
        )
      }
    }
  }

  fun download() {
    if (app.portal == null) return fail("Not connected")
    val scope = app.accountScope() ?: return fail("Signed out")
    val item = _state.value.collection
    _state.update { it.copy(error = null) }
    app.offlineJobs.start(item.id, OfflineJob.Kind.Collection) { onProgress ->
      val downloader = app.offlineEnvironment.downloader() ?: error("Not connected")
      downloader.download(item, scope, onProgress)
    }
  }

  /** Ask first: how many photos would go with this draft. */
  fun askDiscard(draft: DraftEntity) {
    viewModelScope.launch {
      val photos = runCatching {
        app.db.blobs().forFeature(draft.collectionId, draft.dataLayerId.orEmpty(), draft.layerKey.orEmpty(), draft.id).size
      }.getOrDefault(0)
      _state.update { it.copy(discardAsk = DiscardAsk(draft, photos)) }
    }
  }

  fun cancelDiscard() {
    _state.update { it.copy(discardAsk = null) }
  }

  /** Throw a draft away, with the photos taken for it. */
  fun discardDraft(draft: DraftEntity) {
    _state.update { it.copy(discardAsk = null) }
    viewModelScope.launch {
      val scope = app.accountScope()
      if (scope != null && scope.ownsDraft(draft)) {
        val layerKey = draft.layerKey
        val dataLayerId = draft.dataLayerId
        if (layerKey != null && dataLayerId != null) {
          runCatching { app.blobStore.deleteForFeature(scope, draft.collectionId, dataLayerId, layerKey, draft.id) }
        }
        app.db.drafts().delete(draft.id)
      }
      refresh()
    }
  }

  /** Step one: say what goes (and how much of it was never sent) before anything is deleted. */
  fun askRemove() {
    val scope = app.accountScope() ?: return fail("Signed out")
    viewModelScope.launch {
      val preview = CollectionRemoval(app.db, app.blobStore).preview(scope, _state.value.collection.id)
      _state.update { it.copy(removeAsk = RemoveAsk(preview), error = null) }
    }
  }

  fun cancelRemove() {
    _state.update { it.copy(removeAsk = null) }
  }

  /** Confirm: a second, sharper question when unsent work would be lost; otherwise remove now. */
  fun confirmRemove() {
    val ask = _state.value.removeAsk ?: return
    if (ask.preview.losesWork && !ask.final) {
      _state.update { it.copy(removeAsk = ask.copy(final = true)) }
      return
    }
    val scope = app.accountScope() ?: return fail("Signed out")
    _state.update { it.copy(removeAsk = null, busy = true) }
    viewModelScope.launch {
      try {
        val done = CollectionRemoval(app.db, app.blobStore).remove(scope, _state.value.collection.id)
        if (!done) fail(getApplication<Application>().getString(org.gratisgis.field.R.string.collection_remove_sending))
      } catch (t: Throwable) {
        fail(t.message ?: t.toString())
      } finally {
        _state.update { it.copy(busy = false) }
        refresh()
      }
    }
  }

  private fun fail(message: String) {
    _state.update { it.copy(error = message) }
  }
}
