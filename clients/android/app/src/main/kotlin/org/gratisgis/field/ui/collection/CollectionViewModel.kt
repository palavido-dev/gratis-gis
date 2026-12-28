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
import org.gratisgis.field.core.network.hasMap
import org.gratisgis.field.feature.sync.DownloadProgress
import org.gratisgis.field.feature.offline.CollectionRemoval
import org.gratisgis.field.feature.offline.OfflineJob
import org.gratisgis.field.feature.offline.RemovalPreview
import org.gratisgis.field.feature.outbox.OutboxRow
import org.gratisgis.field.feature.outbox.observeRefusedPhotos
import org.gratisgis.field.feature.outbox.observeRows
import org.gratisgis.field.feature.sync.CollectionEntry
import org.gratisgis.field.feature.sync.CollectionEntryRules
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

data class CollectionState(
  val collection: ItemSummary,
  val busy: Boolean = false,
  val layers: List<LayerEntity> = emptyList(),
  val featureCount: Int = 0,
  val downloadedAt: String? = null,
  val progress: DownloadProgress? = null,
  val drafts: List<DraftEntity> = emptyList(),
  /** How the map draws each layer (`dataLayerId/layerKey`), for the symbol on a draft's row. Read from the phone's saved map. */
  val layerSpecs: Map<String, org.gratisgis.field.feature.map.MapLayerSpec> = emptyMap(),
  /** The form's words for each classified layer's class values, keyed like [layerSpecs]. */
  val choiceLabels: Map<String, Map<String, String>> = emptyMap(),
  val error: String? = null,
  /** A draft the person asked to discard, with how many photos go with it, waiting on the confirmation. */
  val discardAsk: DiscardAsk? = null,
  val removeAsk: RemoveAsk? = null,
  /** Whether the collection opens on its map or on its forms (see [CollectionEntryRules]). Decided from what is on the device. */
  val opens: CollectionEntry = CollectionEntry.Map,
  /** True when the collection has a map to open at all; a form-first collection may not. */
  val hasMap: Boolean = true,
  /** Tables a new record can be started on, for the form start screen. */
  val formLayers: List<LayerEntity> = emptyList(),
  /** This collection's records still waiting to be sent (the Outbox's rows, narrowed to this collection). */
  val queued: List<OutboxRow> = emptyList(),
  /** Getting a form-first collection ready to fill in without a download. */
  val preparing: Boolean = false,
  /** How many tap buttons the owner set up for Tap mode; 0 hides the Tap mode button. */
  val tapButtons: Int = 0,
  /** Photos of this collection the portal refused: nothing else will send them, so the page says so. */
  val refusedPhotos: Int = 0,
  /** The layers its pick questions choose from that this phone keeps, and the big ones it left out (with the person's choice). */
  val pickKept: List<org.gratisgis.field.core.database.PickSources.Source> = emptyList(),
  val pickChoices: org.gratisgis.field.core.database.PickSources.Choices = org.gratisgis.field.core.database.PickSources.Choices(),
)

data class DiscardAsk(val draft: DraftEntity, val photos: Int)

/**
 * Taking the collection off the device, waiting on the person. [final] is the second step, asked only
 * when work that was never sent would be lost.
 */
data class RemoveAsk(
  val preview: RemovalPreview,
  val final: Boolean = false,
  /** The collection's saved utility network, offered for removal too, when no other collection on the phone uses it. */
  val network: org.gratisgis.field.ui.network.NetworkHost.SavedCopy? = null,
  /** The person's choice for [network]; on until they turn it off. */
  val alsoNetwork: Boolean = true,
  /** The collection has a saved network that stays, because another downloaded collection uses it. */
  val networkKept: Boolean = false,
)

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
    viewModelScope.launch {
      app.outboxEnvironment.observeRows().collect { rows ->
        _state.update { it.copy(queued = rows.filter { r -> r.collectionId == collection.id }) }
      }
    }
    viewModelScope.launch {
      app.outboxEnvironment.observeRefusedPhotos().collect { photos ->
        _state.update { it.copy(refusedPhotos = photos.count { p -> p.collectionId == collection.id }) }
      }
    }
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
      val layers = if (own) app.db.layers().forCollection(id) else emptyList()
      val links = if (own) org.gratisgis.field.feature.sync.RelatedLinks.load(app.db, id) else emptyList()
      val data = _state.value.collection.data ?: stored?.dataJson?.let { runCatching { kotlinx.serialization.json.Json.parseToJsonElement(it) as? kotlinx.serialization.json.JsonObject }.getOrNull() }
      // Shown under the name the map's layer list uses, not the data layer's own ('Issue reports', not 'Submissions').
      val mapNames = if (own) app.mapRepository.layerNames(id) else emptyMap()
      val specs = if (own) runCatching { app.mapRepository.layerSpecs(id) }.getOrDefault(emptyMap()) else emptyMap()
      _state.update {
        it.copy(
          opens = CollectionEntryRules.resolve(data, layers, links),
          tapButtons = org.gratisgis.field.ui.tap.TapBoard.buttons(data).size,
          hasMap = _state.value.collection.hasMap(),
          formLayers = CollectionEntryRules.formTargets(layers, links).map { l -> mapNames["${l.dataLayerId}/${l.layerKey}"]?.let { n -> l.copy(label = n) } ?: l },
          layers = layers.map { l -> mapNames["${l.dataLayerId}/${l.layerKey}"]?.let { n -> l.copy(label = n) } ?: l },
          layerSpecs = specs,
          choiceLabels = if (own) runCatching { org.gratisgis.field.ui.recent.ChoiceLabels.forLayers(app, id, specs) }.getOrDefault(emptyMap()) else emptyMap(),
          featureCount = if (own) app.db.features().countOwnForCollection(id) else 0,
          pickKept = if (own) org.gratisgis.field.core.database.PickSources.load(app.db, id) else emptyList(),
          pickChoices = if (own) org.gratisgis.field.core.database.PickSources.loadChoices(app.db, id) else org.gratisgis.field.core.database.PickSources.Choices(),
          downloadedAt = if (own) stored?.downloadedAt else null,
          drafts = if (scope == null) emptyList()
          else app.db.drafts().forCollection(id).filter { d ->
            // A draft on the map needs its place to be resumed; a record on a table has none and never will.
            scope.ownsDraft(d) && (d.geometryJson != null || layers.none { l -> l.dataLayerId == d.dataLayerId && l.layerKey == d.layerKey } || layers.any { l -> l.dataLayerId == d.dataLayerId && l.layerKey == d.layerKey && (l.geometryType == null || CollectionEntryRules.formTargets(listOf(l)).isNotEmpty()) })
          },
        )
      }
    }
  }

  /** The person chose to keep a big pick source on this phone anyway: remember it for this collection, then download. */
  fun keepBigSource(dataLayerId: String, layerKey: String) {
    viewModelScope.launch {
      val id = _state.value.collection.id
      val ps = org.gratisgis.field.core.database.PickSources
      val c = ps.loadChoices(app.db, id)
      val key = ps.layerId(dataLayerId, layerKey)
      ps.saveChoices(app.db, id, c.copy(allowed = (c.allowed + key).distinct(), skipped = c.skipped.filterNot { it.dataLayerId == dataLayerId && it.layerKey == layerKey }), java.time.Instant.now().toString())
      refresh()
      download()
    }
  }

  /** Undo that: the layer's rows leave the phone and the questions search it on the portal again. */
  fun stopKeepingBigSource(dataLayerId: String, layerKey: String) {
    viewModelScope.launch {
      val id = _state.value.collection.id
      val ps = org.gratisgis.field.core.database.PickSources
      val now = java.time.Instant.now().toString()
      val c = ps.loadChoices(app.db, id)
      val sources = ps.load(app.db, id)
      val gone = sources.firstOrNull { it.dataLayerId == dataLayerId && it.layerKey == layerKey }
      app.db.features().deleteForLayer(id, dataLayerId, layerKey)
      app.db.forms().upsert(ps.entity(id, sources - listOfNotNull(gone).toSet(), now))
      val note = org.gratisgis.field.core.database.PickSources.Skipped(dataLayerId, layerKey, gone?.label.orEmpty().ifBlank { dataLayerId.take(8) }, gone?.featureCount ?: 0)
      ps.saveChoices(app.db, id, c.copy(allowed = c.allowed - ps.layerId(dataLayerId, layerKey), skipped = c.skipped + note), now)
      refresh()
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
    }.also { started ->
      if (started) org.gratisgis.field.feature.offline.DownloadKeepAliveHost.start(app)
    }
  }

  /**
   * A form-first collection can be filled in without downloading it: fetch its layers' schemas and forms
   * (no records), then [onReady]. Needs a connection; says so when it fails.
   */
  fun prepareOnline(onReady: () -> Unit) {
    val client = app.portal ?: return fail("Not connected")
    val scope = app.accountScope() ?: return fail("Signed out")
    _state.update { it.copy(preparing = true, error = null) }
    viewModelScope.launch {
      try {
        val downloader = app.offlineEnvironment.downloader() ?: error("Not connected")
        withContext(Dispatchers.IO) { downloader.provision(client.getItem(_state.value.collection.id), scope) }
        refresh()
        onReady()
      } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
      } catch (t: Throwable) {
        fail(t.message ?: t.toString())
      } finally {
        _state.update { it.copy(preparing = false) }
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

  /** Step one: say what goes (and how much of it was never sent) before anything is deleted. */
  fun askRemove() {
    val scope = app.accountScope() ?: return fail("Signed out")
    viewModelScope.launch {
      val preview = CollectionRemoval(app.db, app.blobStore, app.pictures.keeper).preview(scope, _state.value.collection.id)
      val offer = networkOffer(scope)
      _state.update { it.copy(removeAsk = RemoveAsk(preview, network = offer.first, networkKept = offer.second), error = null) }
    }
  }

  /** Whether to also remove the saved network along with the collection. */
  fun setAlsoNetwork(on: Boolean) {
    _state.update { s -> s.removeAsk?.let { s.copy(removeAsk = it.copy(alsoNetwork = on)) } ?: s }
  }

  /**
   * The saved copy of this collection's network, when there is one and no other collection downloaded on this phone
   * links to the same network (removing it would only mean downloading it again for that one).
   */
  private suspend fun networkOffer(scope: org.gratisgis.field.core.database.AccountScope): Pair<org.gratisgis.field.ui.network.NetworkHost.SavedCopy?, Boolean> =
    kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
      val own = _state.value.collection
      val id = networkIdOf(own.data) ?: return@withContext null to false
      val copy = app.networks.savedCopies().firstOrNull { it.id == id } ?: return@withContext null to false
      val others = app.db.collections().all().filter { it.id != own.id && it.downloadedAt != null && scope.ownsCollection(it) }
      val usedElsewhere = others.any { row ->
        networkIdOf(runCatching { kotlinx.serialization.json.Json.parseToJsonElement(row.dataJson) as? kotlinx.serialization.json.JsonObject }.getOrNull()) == id
      }
      if (usedElsewhere) null to true else copy to false
    }

  private fun networkIdOf(data: kotlinx.serialization.json.JsonObject?): String? =
    (data?.get("networkId") as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotEmpty() }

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
        val removal = CollectionRemoval(app.db, app.blobStore, app.pictures.keeper)
        val id = _state.value.collection.id
        // A kept edit queued a moment ago lands first, so the removal deletes it; it cannot write its row back afterwards.
        org.gratisgis.field.ui.details.EditDrafts.settle()
        when (removal.removeConfirmed(scope, id, confirmed = ask.preview)) {
          CollectionRemoval.Result.Sending -> fail(getApplication<Application>().getString(org.gratisgis.field.R.string.collection_remove_sending))
          // The wait for a running download can be long; work saved meanwhile was not in what the person agreed to lose.
          CollectionRemoval.Result.MoreToLose -> _state.update { it.copy(removeAsk = ask.copy(preview = removal.preview(scope, id), final = false)) }
          CollectionRemoval.Result.Removed -> if (ask.alsoNetwork) ask.network?.let { runCatching { app.networks.removeCopy(it.id) } }
        }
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
