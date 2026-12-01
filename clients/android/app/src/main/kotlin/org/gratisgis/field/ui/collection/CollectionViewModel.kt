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
import org.gratisgis.field.feature.sync.OfflineDownloader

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
)

data class DiscardAsk(val draft: DraftEntity, val photos: Int)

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
    val portal = app.portal ?: return fail("Not connected")
    val scope = app.accountScope() ?: return fail("Signed out")
    viewModelScope.launch {
      _state.update { it.copy(busy = true, error = null, progress = null) }
      try {
        val downloader = OfflineDownloader(portal, app.db, app.engine.await(), app.packageDir)
        downloader.download(_state.value.collection, scope) { p -> _state.update { it.copy(progress = p) } }
      } catch (t: Throwable) {
        fail(t.message ?: t.toString())
      } finally {
        _state.update { it.copy(busy = false) }
        refresh()
      }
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

  private fun fail(message: String) {
    _state.update { it.copy(error = message) }
  }
}
