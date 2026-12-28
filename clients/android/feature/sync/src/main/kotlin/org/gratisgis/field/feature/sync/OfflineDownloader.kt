// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import org.gratisgis.field.core.database.PickSources
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull
import org.gratisgis.field.core.database.AccessCheck
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.CollectionEntity
import org.gratisgis.field.core.database.FeatureEntity
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.core.database.deleteByGlobalIds
import org.gratisgis.field.core.database.OfflinePackageEntity
import org.gratisgis.field.core.database.replaceLayers
import org.gratisgis.field.core.database.SharedPackages
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.network.ItemSummary
import org.gratisgis.field.core.network.LayerDeltaResponse
import org.gratisgis.field.core.network.OfflineArea
import org.gratisgis.field.core.network.OfflineAreaRequest
import org.gratisgis.field.core.network.OfflineAreaWithPackage
import org.gratisgis.field.core.network.OfflinePackageKeys
import org.gratisgis.field.core.network.withExtras
import org.gratisgis.field.core.network.OfflinePackageSummary
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalError
import org.gratisgis.field.core.network.targets
import java.io.File
import java.time.Instant

/** Live status for the UI, as the download runs. */
data class DownloadProgress(
  val phase: String,
  val detail: String = "",
  val layers: Int = 0,
  val features: Int = 0,
  val forms: Int = 0,
  val packageBytes: Long = 0,
  val packageTotal: Long? = null,
  /** While the portal prepares the map: percent done (0 to 99), or null when it cannot say yet. */
  val prepPercent: Int? = null,
  /** Rough seconds left in the portal build, or null while too early to guess. */
  val prepEtaSeconds: Long? = null,
  val shortfalls: List<String> = emptyList(),
  /** Labels of the layers whose features were limited to the offline
   *  areas because the layer is large. */
  val limitedLayers: List<String> = emptyList(),
  /** Imagery tiles the portal left blank because the tile service was busy (an area download). */
  val skippedTiles: Int = 0,
  /** The portal's words when an imagery map could not be built but the others were saved; empty when it gave none. */
  val imageryFailure: String? = null,
  /** Map files this run did not download because the phone already held them (shared with another collection). */
  val reusedMaps: Int = 0,
  /** Map files this run handled (downloaded or reused), so the screen can tell all-reused from some-reused. */
  val mapsTotal: Int = 0,
)

/**
 * Take a data_collection offline: resolve its map's editable layers,
 * cache their features and schemas, fetch bound forms, and download
 * every ready basemap package. Mirrors `downloadDeployment` in
 * apps/portal-web/src/lib/offline-download.ts, with pick lists (kept in the form table under a
 * `picklist:` key) and minus attachments for now. A layer is cached whole, except that a layer
 * with more than [OfflineDownloadRules.LIMIT_TO_AREAS_ABOVE] features
 * is pulled only inside the box around the collection's offline areas
 * (the summary lists those layers).
 *
 * The cached copy belongs to the account that downloaded it
 * ([AccountScope]). Downloading a copy another account (or no
 * recorded account) left on the device first drops its features and
 * cursors, so nothing that account could read is carried over.
 *
 * Feature refresh uses `GET .../delta?since=N` when a per-layer
 * `syncVersion` cursor is already stored (portal-web #350 /
 * R4-android-field-delta), paging with `nextSince` / `nextAfter`.
 * First package (or unknown / broken cursor) reads the head cursor
 * first, then pulls the full GeoJSON with keyset paging.
 * docs/sync-protocol.md.
 *
 * Layer resolution follows apps/portal-web/src/app/items/[id]/field/page.tsx:
 * a map layer with `source.kind === 'data-layer'` names a data_layer
 * item and optionally a v3 sublayer key; the sublayer's `fields`,
 * `geometryType`, `editingPolicy` and `editingEnabled` come from the
 * data_layer item; the form binding comes from the collection.
 */
class OfflineDownloader(
  private val portal: PortalClient,
  private val db: FieldDatabase,
  private val engine: FieldEngine,
  private val packageDir: File,
  /** Keeps the pictures the collection's forms show; null where the host has none. A failure here never fails a download. */
  private val pictures: PictureKeeper? = null,
) {
  private val json = Json { ignoreUnknownKeys = true }

  companion object {
    /** A download is not a save: a rule pick list may take longer than the 2 s a save waits. */
    const val RULE_LIST_DOWNLOAD_TIMEOUT_MS = 15_000L

    /** One lock per collection, shared by every downloader in the process. */
    private val locks = java.util.concurrent.ConcurrentHashMap<String, Mutex>()
    private fun lockFor(collectionId: String): Mutex = locks.getOrPut(collectionId) { Mutex() }

    /**
     * Runs [block] holding the collection's download lock, so it never overlaps a download or a provision of the same
     * collection (removing a copy must not race a download that is still writing its layers and records).
     */
    suspend fun <T> withCollectionLock(collectionId: String, block: suspend () -> T): T = lockFor(collectionId).withLock { block() }

    /** Page size for the keyset-paged full GeoJSON pull. */
    const val FULL_PAGE_LIMIT = 5_000
  }

  /** Every broad catch below calls this first, so a cancelled
   *  download stops instead of logging each remaining step as a
   *  shortfall. */
  private suspend fun rethrowIfCancelled() = currentCoroutineContext().ensureActive()

  /** Takes the collection's lock: a download and a [provision] of the same collection never overlap. */
  suspend fun download(
    collection: ItemSummary,
    scope: AccountScope,
    onProgress: (DownloadProgress) -> Unit,
    /** The box the person chose on the phone: a large layer is pulled inside it as well as the owner's areas. */
    clipBox: List<Double>? = null,
  ) {
    lockFor(collection.id).withLock { downloadLocked(collection, scope, onProgress, clipBox) }
  }

  private suspend fun downloadLocked(
    collection: ItemSummary,
    scope: AccountScope,
    onProgress: (DownloadProgress) -> Unit,
    clipBox: List<Double>? = null,
  ) {
    var progress = DownloadProgress(phase = "resolving")
    fun report(p: DownloadProgress) { progress = p; onProgress(p) }
    val shortfalls = mutableListOf<String>()
    val data = collection.data ?: error("Collection ${collection.id} has no data")
    val mapId = data["mapId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotEmpty() }
    if (mapId == null && collection.targets().isEmpty()) error("Collection has no map and no layers")

    val stored = db.collections().get(collection.id)
    if (stored != null && !scope.ownsCollection(stored)) {
      // Another account's copy (or one from before owners were
      // recorded). Its rows were read with that account's access, so
      // start from nothing: no features, no cursors to delta from.
      db.features().deleteForCollection(collection.id)
      db.layers().deleteForCollection(collection.id)
      db.forms().delete(PickSources.key(collection.id))
      db.forms().delete(PickSources.choicesKey(collection.id))
      db.forms().deleteWithPrefix(org.gratisgis.field.core.database.AccessCheck.prefix(collection.id))
    }
    val own = stored != null && scope.ownsCollection(stored)

    // Keep prior syncVersion cursors (and the box each is good for)
    // across the layer wipe+reupsert so a refresh can delta instead of
    // re-pulling every feature.
    val priorLayers = if (own) db.layers().forCollection(collection.id) else emptyList()
    val priorByKey = priorLayers.associateBy { "${it.dataLayerId}:${it.layerKey}" }
    // A refresh keeps the previous stamp until this run finishes: the
    // data from the last run is still on the device, and a refresh
    // that fails part way must not make it read as never downloaded.
    val priorDownloadedAt = if (own) stored?.downloadedAt else null
    val envelope = OfflineDownloadRules.offlineAreaEnvelope(data)
    val featureCounts = HashMap<String, Long>()

    // Editable layers.
    // A form-first collection has no map: its layers are its targets.
    val map = mapId?.let { portal.getItem(it) }
    val priorLinks = if (own) RelatedLinks.load(db, collection.id) else emptyList()
    val links = mutableListOf<RelatedLink>()
    val layerRules = HashMap<String, JsonElement>()
    val accessRows = mutableListOf<FormEntity>()
    val layers = resolveLayers(collection, map, priorLayers, shortfalls, featureCounts, priorLinks, links, layerRules, accessRows, scope).map { layer ->
      val prior = priorByKey["${layer.dataLayerId}:${layer.layerKey}"]
      if (prior?.syncVersion != null) layer.copy(syncVersion = prior.syncVersion, syncBboxJson = prior.syncBboxJson, syncClipFingerprint = prior.syncClipFingerprint) else layer
    }
    if (shortfalls.isNotEmpty()) report(progress.copy(shortfalls = shortfalls.toList()))
    db.collections().upsert(
      CollectionEntity(
        id = collection.id,
        title = collection.title,
        mapId = mapId.orEmpty(),
        dataJson = data.toString(),
        downloadedAt = priorDownloadedAt,
        ownerUserId = scope.userId,
        portal = scope.portal,
      ),
    )
    // The layers and what goes with them (links, rules) in one step: a stop part way leaves the old set whole.
    db.replaceLayers(
      collection.id,
      layers,
      accessRows + listOf(linksEntity(collection.id, links, Instant.now().toString()), LayerRules.entity(db, collection.id, layerRules, Instant.now().toString())),
    )
    report(progress.copy(phase = "features", layers = layers.size))

    val now = Instant.now().toString()
    var featureCount = 0
    var layersPulled = 0
    val layersAfter = layers.toMutableList()
    val limited = mutableListOf<String>()
    for ((index, layer) in layers.withIndex()) {
      report(progress.copy(detail = layer.label))
      try {
        val cursor = layer.syncVersion
        // What a full pull of this layer would fetch now, and what the
        // cache holds. A delta keeps the box the cache was pulled for;
        // when that box misses part of what is wanted now (the areas
        // moved, or the layer is no longer limited), pull in full.
        val have = OfflineDownloadRules.decodeBox(layer.syncBboxJson)
        val count = featureCounts["${layer.dataLayerId}:${layer.layerKey}"]
        // No count this run (its item could not be read) keeps the box
        // the cache already has, rather than pulling a large layer whole.
        // A table has no place, so a box cannot limit it: it comes whole (a related table must, or a
        // parent inside the areas would show none of its records).
        val want = OfflineDownloadRules.wantBox(layer.geometryType != null, count, have, envelope, clipBox)
        val pulled = if (cursor != null && OfflineDownloadRules.covers(have, want)) {
          try {
            pullLayerDelta(collection.id, layer, cursor, now, have, access = true, ownLayer = true).let { p ->
              // Read under another access than the server's now: after the updates, the layer is read whole once more
              // and what that read does not return goes (resumable, and only when complete).
              if (p.needsCheck) p.copy(layer = accessCheck(collection.id, p.layer, have, now)) else p
            }
          } catch (t: Throwable) {
            // Corrupt / unknown cursor or an older server: fall back
            // to a full GeoJSON once and re-seed (research
            // R4-android-field-delta). A transient failure is not one
            // of those and stays a shortfall.
            rethrowIfCancelled()
            if (OfflineDownloadRules.shouldFallbackToFull(t)) {
              pullFullAndSeed(collection.id, layer, now, want, access = true)
            } else {
              throw t
            }
          }
        } else {
          pullFullAndSeed(collection.id, layer, now, want, access = true)
        }
        // No check pending (a full read just seeded it, or the access is unchanged): an old unfinished one is stale.
        if (!pulled.needsCheck) AccessCheck.clear(db, collection.id, layer.dataLayerId, layer.layerKey)
        val updated = pulled
        layersAfter[index] = updated.layer
        if (updated.layer.syncBboxJson != null) {
          limited += layer.label
          report(progress.copy(limitedLayers = limited.toList()))
        }
        db.layers().upsertAll(listOf(updated.layer))
        featureCount += updated.applied
        layersPulled += 1
        report(progress.copy(features = featureCount))
      } catch (t: Throwable) {
        rethrowIfCancelled()
        if (OfflineDownloadRules.noLongerReadable(t)) {
          // Not allowed, or gone: the rows were read under access the person no longer has, so they go. Records not
          // yet sent stay in the Outbox and say why they cannot be sent.
          db.features().deleteForLayer(collection.id, layer.dataLayerId, layer.layerKey)
          AccessCheck.clear(db, collection.id, layer.dataLayerId, layer.layerKey)
          db.layers().upsertAll(listOf(layer.copy(syncVersion = null, syncBboxJson = null, syncClipFingerprint = null)))
          layersAfter[index] = layer.copy(syncVersion = null, syncBboxJson = null, syncClipFingerprint = null)
          shortfalls += "${layer.label}: no longer available to you, so its records were removed from this phone"
        } else {
          shortfalls += "${layer.label}: ${t.message}"
        }
        report(progress.copy(shortfalls = shortfalls.toList()))
      }
    }

    // Bound forms and the pick lists they use.
    val wantedPicks = fetchFormsAndPickLists(collection.id, keepPictures = true, layersAfter, now, scope, shortfalls, progress, ::report)
    // The layers its pick questions choose from, kept with the collection (only when every form was read).
    val pickSources = pullPickSources(collection.id, own, wantedPicks, layersAfter, now, shortfalls, progress, ::report)

    // Prepared basemap packages: every ready area.
    report(progress.copy(phase = "packages"))
    val areas: List<OfflineAreaWithPackage> = if (mapId == null) emptyList() else try {
      portal.listOfflineAreas(collection.id).areas
    } catch (t: Throwable) {
      // Same as any other step: a shortfall, not the end of the run.
      // The packages already on the device stay as they are.
      rethrowIfCancelled()
      shortfalls += "basemap areas: ${t.message}"
      report(progress.copy(shortfalls = shortfalls.toList()))
      emptyList()
    }
    val storedPackages = db.offlinePackages().forCollection(collection.id).associateBy { it.areaId }
    for (entry in areas) {
      val current = entry.current ?: continue
      if (current.status != "ready") continue
      // A package id names one build of the area. The same id with
      // its file still in place is the file we already have, so a
      // feature refresh does not pull hundreds of MB again.
      if (OfflineDownloadRules.isPackageCurrent(storedPackages[entry.area.id], current.id)) continue
      report(progress.copy(detail = entry.area.name, packageBytes = 0, packageTotal = current.sizeBytes))
      try {
        val reused = fetchAndRecordPackage(collection.id, entry, current, now) { received, total ->
          report(progress.copy(packageBytes = received, packageTotal = total ?: current.sizeBytes))
        }
        report(progress.copy(mapsTotal = progress.mapsTotal + 1, reusedMaps = progress.reusedMaps + if (reused) 1 else 0))
      } catch (t: Throwable) {
        rethrowIfCancelled()
        shortfalls += "package ${entry.area.name}: ${t.message}"
        report(progress.copy(shortfalls = shortfalls.toList()))
      }
    }

    // A run in which no layer's features could be fetched has not
    // downloaded anything new, so it keeps the previous stamp (null
    // on a first download) rather than claiming it did.
    val fetchedAny = layers.isEmpty() || layersPulled > 0
    val downloadedAt = if (fetchedAny) now else priorDownloadedAt
    db.collections().upsert(
      CollectionEntity(
        collection.id,
        collection.title,
        mapId.orEmpty(),
        data.toString(),
        downloadedAt = downloadedAt,
        ownerUserId = scope.userId,
        portal = scope.portal,
      ),
    )
    // Features of layers the map no longer has cannot be opened from
    // this collection, so a run that fetched something drops them.
    // Layers whose item could not be reached this time are still in
    // `layers` and keep their rows. Basemap packages of removed areas
    // stay until the collection itself is removed from the device.
    if (fetchedAny) {
      for (gone in OfflineDownloadRules.layersToPrune(db.features().cachedLayers(collection.id), layers + PickSources.asLayers(collection.id, pickSources))) {
        db.features().deleteForLayer(collection.id, gone.dataLayerId, gone.layerKey)
      }
    }
    report(progress.copy(phase = "done", detail = ""))
  }

  /**
   * Make a collection ready to capture on without taking its features:
   * its layers' schemas, bound forms and pick lists, no features and no
   * basemap packages. For a collection drawn live from the portal, so a
   * person can add to it online; the edits queue and sync like any other.
   * The row keeps its downloaded stamp (null when it never was), so the
   * collection still reads as not downloaded. Another account's copy is
   * wiped first, as in [download]. Throws when the collection or its map
   * cannot be read, or when no layer can be resolved at all.
   */
  suspend fun provision(collection: ItemSummary, scope: AccountScope, onProgress: (DownloadProgress) -> Unit = {}) {
    // Under the collection's lock, so the stamp and cursors it keeps are the ones a running download has left.
    lockFor(collection.id).withLock { provisionLocked(collection, scope, onProgress) }
  }

  private suspend fun provisionLocked(collection: ItemSummary, scope: AccountScope, onProgress: (DownloadProgress) -> Unit) {
    val shortfalls = mutableListOf<String>()
    val data = collection.data ?: error("Collection ${collection.id} has no data")
    val mapId = data["mapId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotEmpty() }
    if (mapId == null && collection.targets().isEmpty()) error("Collection has no map and no layers")
    val stored = db.collections().get(collection.id)
    if (stored != null && !scope.ownsCollection(stored)) {
      db.features().deleteForCollection(collection.id)
      db.layers().deleteForCollection(collection.id)
      db.forms().delete(PickSources.key(collection.id))
      db.forms().delete(PickSources.choicesKey(collection.id))
      db.forms().deleteWithPrefix(org.gratisgis.field.core.database.AccessCheck.prefix(collection.id))
    }
    val own = stored != null && scope.ownsCollection(stored)
    val priorLayers = if (own) db.layers().forCollection(collection.id) else emptyList()
    val priorByKey = priorLayers.associateBy { "${it.dataLayerId}:${it.layerKey}" }
    val map = mapId?.let { portal.getItem(it) }
    val priorLinks = if (own) RelatedLinks.load(db, collection.id) else emptyList()
    val links = mutableListOf<RelatedLink>()
    val layerRules = HashMap<String, JsonElement>()
    val accessRows = mutableListOf<FormEntity>()
    val layers = resolveLayers(collection, map, priorLayers, shortfalls, HashMap(), priorLinks, links, layerRules, accessRows, scope).map { layer ->
      // Keep a downloaded copy's cursors: provisioning must not make its next refresh a full pull.
      val prior = priorByKey["${layer.dataLayerId}:${layer.layerKey}"]
      if (prior?.syncVersion != null) layer.copy(syncVersion = prior.syncVersion, syncBboxJson = prior.syncBboxJson, syncClipFingerprint = prior.syncClipFingerprint) else layer
    }
    if (layers.isEmpty() && shortfalls.isNotEmpty()) error(shortfalls.first())
    db.collections().upsert(
      CollectionEntity(
        id = collection.id,
        title = collection.title,
        mapId = mapId.orEmpty(),
        dataJson = data.toString(),
        downloadedAt = if (own) stored?.downloadedAt else null,
        ownerUserId = scope.userId,
        portal = scope.portal,
      ),
    )
    // The layers and what goes with them (links, rules) in one step: a stop part way leaves the old set whole.
    db.replaceLayers(
      collection.id,
      layers,
      accessRows + listOf(linksEntity(collection.id, links, Instant.now().toString()), LayerRules.entity(db, collection.id, layerRules, Instant.now().toString())),
    )
    val start = DownloadProgress(phase = "resolving", layers = layers.size, shortfalls = shortfalls.toList())
    onProgress(start)
    fetchFormsAndPickLists(collection.id, keepPictures = false, layers, Instant.now().toString(), scope, shortfalls, start, onProgress)
  }

  /**
   * Fetch the forms bound to [layers] and the pick lists their fields and
   * questions name, into Room. A failure is a shortfall, not the end of the run.
   */
  private suspend fun fetchFormsAndPickLists(
    collectionId: String,
    /** False for live-capture provisioning: the collection is drawn from the portal, so it keeps no pictures and gets no entry. */
    keepPictures: Boolean,
    layersAfter: List<LayerEntity>,
    now: String,
    scope: AccountScope,
    shortfalls: MutableList<String>,
    start: DownloadProgress,
    emit: (DownloadProgress) -> Unit,
  ): List<PickSources.Wanted>? {
    var progress = start
    fun report(p: DownloadProgress) { progress = p; emit(p) }
    report(progress.copy(phase = "forms"))
    val wantedPicks = LinkedHashSet<PickSources.Wanted>()
    var formCount = 0
    // The pick lists the forms need, from the layers' fields and from hand-built forms.
    val pickListIds = linkedSetOf<String>()
    val pictureAddresses = linkedSetOf<String>()
    var formFailed = false
    for (layer in layersAfter) pickListIds += PickListRefs.fromFields(layer.fieldsJson)
    for (formId in layersAfter.mapNotNull { it.boundFormItemId }.distinct()) {
      try {
        val form = portal.getItem(formId)
        val schema = form.data ?: error("form has no schema")
        db.forms().upsert(
          FormEntity(
            id = formId,
            schemaJson = schema.toString(),
            requiredEngineVersion = schema["requiredEngineVersion"]?.jsonPrimitive?.intOrNull,
            cachedAt = now,
          ),
        )
        pickListIds += PickListRefs.fromQuestions(schema["questions"])
        wantedPicks += PickSources.wanted(schema["questions"])
        pictureAddresses += PictureRefs.fromQuestions(schema["questions"])
        formCount += 1
        report(progress.copy(forms = formCount))
      } catch (t: Throwable) {
        rethrowIfCancelled()
        formFailed = true
        shortfalls += "form ${formId.take(8)}: ${t.message}"
        report(progress.copy(shortfalls = shortfalls.toList()))
      }
    }

    // Pick lists, kept in the same table as forms under a prefixed key:
    // a select question's choices come from them at fill-in time.
    report(progress.copy(phase = "picklists"))
    for (listId in pickListIds) {
      try {
        val list = portal.getItem(listId)
        val listData = list.data ?: error("pick list has no data")
        db.forms().upsert(
          FormEntity(id = PickListRefs.key(scope, listId), schemaJson = listData.toString(), requiredEngineVersion = null, cachedAt = now),
        )
      } catch (t: Throwable) {
        rethrowIfCancelled()
        shortfalls += "pick list ${listId.take(8)}: ${t.message}"
        report(progress.copy(shortfalls = shortfalls.toList()))
      }
    }
    fetchRuleLists(layersAfter, shortfalls)
    report(progress.copy(shortfalls = shortfalls.toList()))
    // The forms' pictures last: they are bounded in time and number, and a picture that does not arrive is a later fetch,
    // not a shortfall.
    // Only when every form was read: a form that failed keeps its old stored copy, and the pictures of that copy stay listed.
    if (pictures != null && keepPictures && !formFailed) {
      try {
        pictures.keep(collectionId, pictureAddresses.toList())
      } catch (t: Throwable) {
        rethrowIfCancelled()
      }
    }
    // A form that could not be read leaves the sources as they were: what it asks for is not known this time.
    return if (formFailed) null else wantedPicks.toList()
  }

  /**
   * Keep, with the collection, the layers its forms' pick questions choose from, so the question works with no signal.
   * They are read with the signed-in person's own access (so only what they may read ever reaches the phone), whole, a
   * delta from the kept cursor on a refresh, and with no collection header (they are not the collection's own layers).
   * A layer this big is not kept (it is searched on the portal when there is a signal) and the run says so. Returns the
   * sources now kept, which the prune step must not delete.
   */
  private suspend fun pullPickSources(
    collectionId: String,
    own: Boolean,
    wanted: List<PickSources.Wanted>?,
    layersAfter: List<LayerEntity>,
    now: String,
    shortfalls: MutableList<String>,
    start: DownloadProgress,
    emit: (DownloadProgress) -> Unit,
  ): List<PickSources.Source> {
    val prior = if (own) PickSources.load(db, collectionId) else emptyList()
    // Forms unknown this time: carry on with what was kept.
    if (wanted == null) return prior
    val kept = mutableListOf<PickSources.Source>()
    val choices = PickSources.loadChoices(db, collectionId)
    val skipped = mutableListOf<PickSources.Skipped>()
    var progress = start
    for (w in wanted) {
      // The collection's own layers are read through the collection already.
      if (layersAfter.any { it.dataLayerId == w.dataLayerId && (w.layerKey == null || it.layerKey == w.layerKey) }) continue
      val before = prior.firstOrNull { it.dataLayerId == w.dataLayerId && (w.layerKey == null || it.layerKey == w.layerKey) }
      var seenKey: String? = w.layerKey
      var seenLabel: String? = before?.label?.takeIf { it.isNotBlank() }
      try {
        val item = try {
          portal.getItem(w.dataLayerId)
        } catch (t: Throwable) {
          rethrowIfCancelled()
          // The item lookup carries no code of its own (it must not tell "no such item" from "not yours"). A refusal there
          // asks the layer read of the kept sublayer, which does: only its code removes the rows.
          val key = before?.layerKey ?: w.layerKey
          if (key != null && ((t is PortalError.Auth && t.status == 403) || t is PortalError.NotFound)) {
            try {
              portal.getLayerDelta(w.dataLayerId, key, since = 0, limit = 1, access = true)
            } catch (probe: Throwable) {
              rethrowIfCancelled()
              if (OfflineDownloadRules.noLongerReadable(probe)) throw probe
            }
          }
          throw t
        }
        val sublayers = item.data?.takeIf { it["version"]?.jsonPrimitive?.intOrNull == 3 }?.get("layers") as? JsonArray
        val sub = (
          if (w.layerKey != null) sublayers?.firstOrNull { (it as? JsonObject)?.get("id")?.jsonPrimitive?.contentOrNull == w.layerKey }
          else sublayers?.firstOrNull { (it as? JsonObject)?.get("geometryType")?.jsonPrimitive?.contentOrNull != null } ?: sublayers?.firstOrNull()
          ) as? JsonObject
        val subId = sub?.get("id")?.jsonPrimitive?.contentOrNull
        if (sub == null || subId == null) {
          shortfalls += "pick source ${w.dataLayerId.take(8)}: layer not found"
          continue
        }
        val label = sub["label"]?.jsonPrimitive?.contentOrNull ?: subId
        seenKey = subId
        seenLabel = label
        progress = progress.copy(detail = label)
        emit(progress)
        val allowed = PickSources.layerId(w.dataLayerId, subId) in choices.allowed
        val count = (sub["featureCount"] as? JsonPrimitive)?.longOrNull
        if (!allowed && count != null && count > PickSources.LARGE_FEATURES) {
          // Too big to keep unless the person says so: no rows (an older copy is dropped by the prune step).
          skipped += PickSources.Skipped(w.dataLayerId, subId, label, count)
          continue
        }
        val fields = sub["fields"] ?: JsonArray(emptyList())
        var src = (before ?: PickSources.Source(w.dataLayerId, subId)).copy(label = label, fieldsJson = fields.toString())
        val layer = src.asLayer(collectionId)
        val limit = if (allowed) null else PickSources.LARGE_FEATURES
        val have = layer.syncVersion
        val pulled = if (have != null) {
          try {
            pullLayerDelta(collectionId, layer, have, now, null, access = true)
          } catch (t: Throwable) {
            rethrowIfCancelled()
            if (OfflineDownloadRules.shouldFallbackToFull(t)) pullFullAndSeed(collectionId, layer, now, null, withCollection = false, maxRows = limit) else throw t
          }
        } else {
          pullFullAndSeed(collectionId, layer, now, null, withCollection = false, maxRows = limit)
        }
        // A layer that grew past the limit since the last read goes too.
        val held = db.features().countForLayer(collectionId, w.dataLayerId, subId).toLong()
        if (limit != null && held > limit) {
          db.features().deleteForLayer(collectionId, w.dataLayerId, subId)
          throw TooLargeToKeep(held)
        }
        src = src.copy(
          syncVersion = pulled.layer.syncVersion, syncBboxJson = null, syncClipFingerprint = pulled.layer.syncClipFingerprint,
          featureCount = held,
        )
        kept += src
      } catch (t: Throwable) {
        rethrowIfCancelled()
        val dropKey = seenKey ?: before?.layerKey
        when {
          t is TooLargeToKeep -> {
            // Counted while reading: too big to keep, and nothing of it left (the older copy is gone too).
            if (dropKey != null) skipped += PickSources.Skipped(w.dataLayerId, dropKey, seenLabel ?: w.dataLayerId.take(8), t.atLeast)
          }
          OfflineDownloadRules.noLongerReadable(t) -> {
            // Unshared, access removed, or deleted: the rows go now (they were read under access the person no longer has).
            if (dropKey != null) db.features().deleteForLayer(collectionId, w.dataLayerId, dropKey)
            shortfalls += "pick source ${w.dataLayerId.take(8)}: no longer available to you"
          }
          else -> {
            // No signal, or the server failed: what was kept stays as it was.
            shortfalls += "pick source ${w.dataLayerId.take(8)}: ${t.message}"
            if (before != null) kept += before
          }
        }
        emit(progress.copy(shortfalls = shortfalls.toList()))
      }
    }
    // What was left out is said on the collection page, with the choice to keep it anyway (and to undo that).
    PickSources.saveChoices(db, collectionId, choices.copy(skipped = skipped), now)
    db.forms().upsert(PickSources.entity(collectionId, kept, now))
    return kept
  }

  /**
   * The pick lists the layers' calculation and check rules read, kept per layer and name (see [DeviceRuleSources]),
   * so the rules still fill with no signal. A failure is a shortfall: the portal applies the rules at sync.
   */
  private suspend fun fetchRuleLists(layers: List<LayerEntity>, shortfalls: MutableList<String>) {
    val collectionId = layers.firstOrNull()?.collectionId ?: return
    val rules = LayerRules.load(db, collectionId)
    val sources = DeviceRuleSources(PortalRuleListApi(portal, RULE_LIST_DOWNLOAD_TIMEOUT_MS), FormRuleListStore(db))
    val byItem = layers
      .filter { LayerRules.deviceRules(rules[LayerRules.layerKey(it.dataLayerId, it.layerKey)]).isNotEmpty() }
      .groupBy({ it.dataLayerId }, { it.layerKey })
    for ((dataLayerId, keys) in byItem) {
      try {
        for (problem in sources.refresh(dataLayerId, keys)) shortfalls += problem
      } catch (t: Throwable) {
        rethrowIfCancelled()
        shortfalls += "rule lists ${dataLayerId.take(8)}: ${t.message}"
      }
    }
  }

  /**
   * Download one prepared basemap area on its own: its current ready
   * package, to the device, and its row. For the offline areas screen,
   * where a person fetches or refreshes one area without re-reading the
   * collection's features. Throws when the area has no ready package or
   * the transfer fails; the previous file stays in place until the new
   * one has arrived whole.
   */
  suspend fun downloadArea(collectionId: String, entry: OfflineAreaWithPackage, onProgress: (DownloadProgress) -> Unit) {
    val current = entry.current?.takeIf { it.status == "ready" } ?: error("This area has no ready basemap package yet")
    val start = DownloadProgress(phase = "packages", detail = entry.area.name, packageTotal = current.sizeBytes)
    onProgress(start)
    val reused = fetchAndRecordPackage(collectionId, entry, current, Instant.now().toString()) { received, total ->
      onProgress(start.copy(packageBytes = received, packageTotal = total ?: current.sizeBytes))
    }
    onProgress(start.copy(phase = "done", detail = "", reusedMaps = if (reused) 1 else 0, mapsTotal = 1))
  }

  /**
   * Save an area the person chose on this phone: ask the portal to
   * build the streets map and the [basemapIds] imagery for [bbox], wait
   * until they are ready (the progress shows "preparing" meanwhile),
   * then download every file. Records are not touched here; the caller
   * downloads the collection first so the data and the map arrive as
   * one step. Throws when the portal refuses the box, when a map
   * cannot be built, or when it is still not ready after [waitMillis] (hours: big imagery builds are slow).
   */
  suspend fun downloadPersonalArea(
    collectionId: String,
    name: String,
    bbox: List<Double>,
    maxZoom: Int,
    basemapIds: List<String>,
    imageryName: String,
    onProgress: (DownloadProgress) -> Unit,
    refresh: Boolean = false,
    waitMillis: Long = 6 * 60 * 60_000L,
    pollMillis: Long = 3_000L,
  ) {
    onProgress(DownloadProgress(phase = "preparing", detail = name))
    val requested = portal.requestOfflineArea(
      collectionId,
      OfflineAreaRequest(name = name, bbox = bbox, maxZoom = maxZoom, basemapIds = basemapIds, refresh = refresh),
    )
    val areaId = requested.area.id
    var rows = listOf(requested).withExtras(imageryName)
    var waited = 0L
    var polls = 0
    val eta = BuildEta()
    // An imagery map the portal could not build does not stop the streets map: it is left out and reported at the end.
    var imageryFailure: String? = null
    while (true) {
      when (val state = PersonalAreaBuild.lenient(rows, rebuilding = refresh)) {
        is PersonalAreaBuild.Ready -> {
          val failed = PersonalAreaBuild.failedImagery(rows)
          if (failed.isNotEmpty()) {
            imageryFailure = failed.first().lastFailure?.error ?: ""
            rows = rows.filterNot { row -> failed.any { it === row } }
          }
          break
        }
        is PersonalAreaBuild.Missing -> throw DownloadFailure(DownloadFailure.Code.AreaGone)
        is PersonalAreaBuild.Failed -> throw DownloadFailure(DownloadFailure.Code.MapFailed, state.reason)
        is PersonalAreaBuild.Waiting -> {
          if (waited >= waitMillis) throw DownloadFailure(DownloadFailure.Code.MapNotReady)
          // A large imagery area can take an hour to build, so wait long and ask less often as time passes.
          val every = pollMillis * (1 + polls / 10).coerceAtMost(5)
          polls += 1
          delay(every)
          waited += every
          val listed = retrying { portal.listOfflineAreas(collectionId).areas }
          rows = listed.filter { it.area.id == areaId }.withExtras(imageryName)
          val build = PersonalAreaBuild.progress(rows)
          onProgress(DownloadProgress(phase = "preparing", detail = name, prepPercent = build?.percent, prepEtaSeconds = eta.update(build, waited)))
        }
      }
    }
    var reusedCount = 0
    var mapCount = 0
    // One bar across every map in the area, not one per file.
    val grandTotal = rows.sumOf { it.current?.sizeBytes ?: 0L }
    var finishedBytes = 0L
    for (row in rows) {
      downloadArea(collectionId, row) { p ->
        if (p.phase == "done") {
          reusedCount += p.reusedMaps
          mapCount += p.mapsTotal
          onProgress(p)
        } else if (p.phase == "packages" && grandTotal > 0L) {
          onProgress(p.copy(packageBytes = finishedBytes + p.packageBytes, packageTotal = grandTotal))
        } else {
          onProgress(p)
        }
      }
      finishedBytes += row.current?.sizeBytes ?: 0L
    }
    onProgress(DownloadProgress(phase = "done", skippedTiles = rows.sumOf { r -> (r.current?.skippedTiles ?: 0) }, reusedMaps = reusedCount, mapsTotal = mapCount, imageryFailure = imageryFailure))
  }

  /** Fetch [current]'s file for [entry]'s area and record it in Room. */
  private suspend fun fetchAndRecordPackage(
    collectionId: String,
    entry: OfflineAreaWithPackage,
    current: OfflinePackageSummary,
    downloadedAt: String,
    onBytes: (Long, Long?) -> Unit,
  ): Boolean {
    val before = db.offlinePackages().forCollection(collectionId).firstOrNull { it.areaId == entry.area.id }
    // Another collection on this phone may already hold this map for these bounds: reuse it instead of downloading again.
    val area = entry.area
    // The package's own box and zooms, not the area's: imagery is built deeper than streets.
    // Never swap this area's own newer file for an older one from elsewhere.
    val reusable = SharedPackages.findReusable(db, collectionId, area.id, current.bbox, current.minZoom, current.maxZoom)
      ?.takeIf { before == null || before.downloadedAt < it.downloadedAt }
    if (reusable != null) {
      db.offlinePackages().upsert(
        OfflinePackageEntity(
          collectionId = collectionId,
          areaId = area.id,
          packageId = current.id,
          areaName = area.name,
          filePath = reusable.filePath,
          sizeBytes = reusable.sizeBytes,
          // Reusing does not make the tiles newer: keep the original stamp so the 90 day rule still counts from the download.
          downloadedAt = reusable.downloadedAt,
        ),
      )
      if (before != null && before.filePath != reusable.filePath) SharedPackages.releaseIfUnused(db, before.filePath)
      rememberArea(collectionId, area)
      return true
    }
    val file = downloadPackage(collectionId, area.id, current.id, onBytes)
    val row = OfflinePackageEntity(
      collectionId = collectionId,
      areaId = area.id,
      packageId = current.id,
      areaName = area.name,
      filePath = file.absolutePath,
      sizeBytes = file.length(),
      downloadedAt = downloadedAt,
    )
    db.offlinePackages().upsert(row)
    if (before != null && before.filePath != row.filePath) SharedPackages.releaseIfUnused(db, before.filePath)
    // A bigger file makes smaller ones on this phone redundant: point them at it and free the space.
    // A file the server finished with blank tiles must not stand in for a complete one.
    if (current.skippedTiles == 0) SharedPackages.mergeSmallerInto(db, row)
    rememberArea(collectionId, entry.area)
    return false
  }

  /**
   * Put the area's box and zoom range into the collection's stored data when it is not there. The map reads where a
   * package applies from that data, and only a whole-collection download refreshes it, so an area downloaded alone
   * (or added on the portal since) would otherwise have a file the map cannot place.
   */
  private suspend fun rememberArea(collectionId: String, area: OfflineArea) {
    val stored = db.collections().get(collectionId) ?: return
    val data = runCatching { json.parseToJsonElement(stored.dataJson).jsonObject }.getOrNull() ?: return
    val id = OfflinePackageKeys.areaOf(area.id)
    val areas = (data["offlineAreas"] as? JsonArray).orEmpty()
    val known = areas.any { el ->
      val o = el as? JsonObject ?: return@any false
      (o["id"] as? JsonPrimitive)?.contentOrNull == id && ((o["bbox"] as? JsonArray)?.size ?: 0) == 4
    }
    if (known) return
    val kept = areas.filterNot { ((it as? JsonObject)?.get("id") as? JsonPrimitive)?.contentOrNull == id }
    val mine = JsonObject(
      mapOf(
        "id" to JsonPrimitive(id),
        "name" to JsonPrimitive(area.name),
        "bbox" to JsonArray(area.bbox.map { JsonPrimitive(it) }),
        "minZoom" to JsonPrimitive(area.minZoom),
        "maxZoom" to JsonPrimitive(area.maxZoom),
      ),
    )
    val next = JsonObject(data + ("offlineAreas" to JsonArray(kept + mine)))
    db.collections().upsert(stored.copy(dataJson = next.toString()))
  }

  /** [needsCheck]: the layer was read under another access than the server's now: see [accessCheck]. */
  private data class LayerPull(val layer: LayerEntity, val applied: Int, val needsCheck: Boolean = false)

  /**
   * Walk `GET .../delta` pages until `truncated` clears, applying each
   * page (upsert + delete). Each truncated page names its last row in
   * `nextSince` / `nextAfter`; the engine's `sync.deltaNext` decides
   * the next request, so a write batch larger than a page arrives
   * whole. Stopping early stores the last version applied completely,
   * never a cursor past rows not yet applied. Mirrors portal-web
   * `pullLayerDelta`.
   */
  private suspend fun pullLayerDelta(
    collectionId: String,
    layer: LayerEntity,
    sinceStart: Long,
    cachedAt: String,
    bbox: Box?,
    /** True for a pick source: the access fingerprint is asked for and kept (see [PickSources]). */
    access: Boolean = false,
    /** One of the collection's own layers: a server that sends no access fingerprint is judged by its clip fingerprint, as before. */
    ownLayer: Boolean = false,
  ): LayerPull {
    var since = sinceStart
    var after: String? = null
    var applied = 0
    var safe = sinceStart
    var needsCheck = false
    for (page in 0 until 100) {
      val body = portal.getLayerDelta(
        layer.dataLayerId,
        layer.layerKey,
        since,
        LayerDeltaApply.DELTA_PAGE_LIMIT,
        after,
        bbox,
        access,
      )
      // A table under an area-limited share: parents entering or leaving the
      // area (or an edited share area) change no row of it, so a delta
      // cannot show them. The server says which parents are visible; when
      // that is not what this copy was pulled for, pull the table whole.
      if (access) {
        // A layer read by the person's own access: a missing or different fingerprint means rows may have left their reach.
        val stalled = if (ownLayer && body.accessFingerprint == null) {
          OfflineDownloadRules.clipChanged(layer.syncClipFingerprint, body.clipFingerprint)
        } else {
          OfflineDownloadRules.accessChanged(layer.syncClipFingerprint, body.accessFingerprint)
        }
        // The changes themselves are valid under the access the person has now, so they are applied as usual: a crew on a
        // weak signal keeps getting its colleagues' edits while the layer's check (a whole read) is still to be done.
        if (stalled) {
          if (ownLayer) needsCheck = true else throw DeltaStalled()
        }
      } else if (OfflineDownloadRules.clipChanged(layer.syncClipFingerprint, body.clipFingerprint)) throw DeltaStalled()
      val (upserts, deletes) = LayerDeltaApply.applyDeltaChanges(
        body.changes,
        collectionId,
        layer.dataLayerId,
        layer.layerKey,
        cachedAt,
      )
      if (upserts.isNotEmpty()) db.features().insertAll(upserts)
      // Chunked: SQLite before Android 11 allows 999 bound values per
      // statement, and a page can carry thousands of tombstones.
      for (chunk in deletes.chunked(OfflineDownloadRules.DELETE_CHUNK)) {
        db.features().deleteByGlobalIds(
          collectionId,
          layer.dataLayerId,
          layer.layerKey,
          chunk,
        )
      }
      applied += upserts.size + deletes.size

      // The step reads only the page flags and its last row.
      val last = body.changes.lastOrNull()
      val step = engine.callOrThrow(
        "sync.deltaNext",
        buildJsonObject {
          put(
            "page",
            buildJsonObject {
              put("syncVersion", JsonPrimitive(body.syncVersion))
              put("truncated", JsonPrimitive(body.truncated))
              body.nextSince?.let { put("nextSince", JsonPrimitive(it)) }
              body.nextAfter?.let { put("nextAfter", JsonPrimitive(it)) }
              put(
                "changes",
                buildJsonArray {
                  if (last != null) {
                    add(
                      buildJsonObject {
                        put("observationId", JsonPrimitive(last.observationId))
                        put("entity", JsonPrimitive(last.entity))
                        put("kind", JsonPrimitive(last.kind))
                        put("syncVersion", JsonPrimitive(last.syncVersion))
                      },
                    )
                  }
                },
              )
            },
          )
          put("since", JsonPrimitive(since))
        },
      ).jsonObject
      when (step["kind"]?.jsonPrimitive?.contentOrNull) {
        "done" -> return LayerPull(layer.copy(syncVersion = step.getValue("cursor").jsonPrimitive.long), applied, needsCheck)
        "stalled" -> throw DeltaStalled()
        else -> {
          safe = step.getValue("safeCursor").jsonPrimitive.long
          since = step.getValue("since").jsonPrimitive.long
          after = step["after"]?.jsonPrimitive?.contentOrNull
        }
      }
    }
    return LayerPull(layer.copy(syncVersion = safe), applied, needsCheck)
  }

  /**
   * The check of a layer whose rows were read under another access than the server's now. A delta only reports rows that
   * changed, so a row that left the person's reach is never reported; reading the layer whole is the only way to know.
   * The server's fingerprint is taken BEFORE the read (never after: a change during the read must show next time). The
   * read keeps where it got to (see [AccessCheck]), so a cut-off connection resumes at the next page, and rows are
   * removed only once every page has arrived. Nothing here touches records not yet sent: those live in the queue.
   * Returns the layer with the fingerprint stored once the read is complete; unchanged when the server gives none.
   */
  private suspend fun accessCheck(collectionId: String, layer: LayerEntity, bbox: Box?, now: String): LayerEntity {
    var state = AccessCheck.load(db, collectionId, layer.dataLayerId, layer.layerKey)
    if (state == null) {
      val head = seedSyncVersionCursor(layer.dataLayerId, layer.layerKey, access = true)
      val fingerprint = head?.accessFingerprint ?: return layer
      state = AccessCheck(fingerprint, OfflineDownloadRules.fullPullStamp(Instant.now(), now), version = head.syncVersion)
      AccessCheck.save(db, collectionId, layer.dataLayerId, layer.layerKey, state, now)
    }
    var cursor = state.cursor
    var at = state.at
    val seen = HashSet<String>()
    try {
      while (true) {
        val text = portal.getLayerGeoJson(
          layer.dataLayerId,
          layer.layerKey,
          bbox = bbox,
          limit = FULL_PAGE_LIMIT,
          cursor = cursor,
          at = at,
          dataCollectionId = collectionId,
        )
        val body = json.parseToJsonElement(text).jsonObject
        val features = body["features"]?.jsonArray ?: JsonArray(emptyList())
        val rows = features.map { f ->
          val obj = f.jsonObject
          val props = obj["properties"] as? JsonObject
          val globalId = props?.get("_global_id")?.jsonPrimitive?.contentOrNull
            ?: obj["id"]?.jsonPrimitive?.contentOrNull
            ?: stableId(obj)
          FeatureEntity(collectionId, layer.dataLayerId, layer.layerKey, globalId, org.gratisgis.field.core.engine.OversizedInline.stripFeature(obj).toString(), state.stamp)
        }
        if (rows.isNotEmpty()) db.features().insertAll(rows)
        if (at == null) at = (body["asOf"] as? JsonPrimitive)?.contentOrNull
        val next = (body["nextCursor"] as? JsonPrimitive)?.contentOrNull
        // A repeated cursor would loop forever; treat it as the end.
        if (next == null || !seen.add(next)) break
        cursor = next
        AccessCheck.save(db, collectionId, layer.dataLayerId, layer.layerKey, state.copy(cursor = cursor, at = at), now)
      }
    } catch (t: Throwable) {
      rethrowIfCancelled()
      // A read the server will no longer continue (its snapshot is gone) starts again next time; anything else resumes.
      if (t is PortalError.Validation || (t is PortalError.NotFound && !OfflineDownloadRules.noLongerReadable(t))) {
        AccessCheck.clear(db, collectionId, layer.dataLayerId, layer.layerKey)
      }
      throw t
    }
    db.features().deleteStaleForLayer(collectionId, layer.dataLayerId, layer.layerKey, state.stamp, state.stamp)
    AccessCheck.clear(db, collectionId, layer.dataLayerId, layer.layerKey)
    // The cursor goes back to where the read started, so the next sync replays what changed since.
    val rewound = listOfNotNull(layer.syncVersion, state.version).minOrNull()
    return layer.copy(syncClipFingerprint = state.fingerprint, syncVersion = rewound)
  }

  /**
   * Full replace + seed. The head cursor is read FIRST: a write that
   * commits during the download is then newer than the stored cursor
   * and the next delta delivers it again (applying is idempotent).
   * Read after the pull, that write would be skipped for good. The
   * GeoJSON is walked with keyset paging (`limit`, then `cursor` and
   * `at` pinned to the first page's `asOf`), which works whether or
   * not the server allows unpaged reads.
   *
   * Each page is written as it arrives, under a stamp of its own, so a
   * large layer is never held in memory whole. Rows from before this
   * pull are removed only once every page has arrived (the ones that
   * no longer exist on the server keep the older stamp). If the pull
   * stops part way the layer still holds every row it had, some of
   * them newer, and the stored cursor is still the old one, so the
   * next delta brings the rest. The layer is never left empty.
   *
   * With a `bbox` only features inside it are pulled, and the sweep
   * then also removes the rows outside it; the box is stored with the
   * cursor so later deltas ask for the same box.
   */
  private suspend fun pullFullAndSeed(
    collectionId: String,
    layer: LayerEntity,
    now: String,
    bbox: Box?,
    /** False for a layer that is not one of the collection's own (a pick question's source): no collection header. */
    withCollection: Boolean = true,
    /** A pick source stops at this many rows (it is then too big to keep): what was written is removed and [TooLargeToKeep] thrown. */
    maxRows: Long? = null,
    /** Ask for and keep the access fingerprint: always for a pick source, and for the collection's own layers. */
    access: Boolean = !withCollection,
  ): LayerPull {
    val head = seedSyncVersionCursor(layer.dataLayerId, layer.layerKey, access)
    val seeded = head?.syncVersion
    val stamp = OfflineDownloadRules.fullPullStamp(Instant.now(), now)
    var written = 0
    var cursor: String? = null
    var at: String? = null
    val seen = HashSet<String>()
    while (true) {
      val text = portal.getLayerGeoJson(
        layer.dataLayerId,
        layer.layerKey,
        bbox = bbox,
        limit = FULL_PAGE_LIMIT,
        cursor = cursor,
        at = at,
        dataCollectionId = if (withCollection) collectionId else null,
      )
      val body = json.parseToJsonElement(text).jsonObject
      val features = body["features"]?.jsonArray ?: JsonArray(emptyList())
      val rows = features.map { f ->
        val obj = f.jsonObject
        val props = obj["properties"] as? JsonObject
        val globalId = props?.get("_global_id")?.jsonPrimitive?.contentOrNull
          ?: obj["id"]?.jsonPrimitive?.contentOrNull
          ?: stableId(obj)
        FeatureEntity(collectionId, layer.dataLayerId, layer.layerKey, globalId, org.gratisgis.field.core.engine.OversizedInline.stripFeature(obj).toString(), stamp)
      }
      if (rows.isNotEmpty()) db.features().insertAll(rows)
      written += rows.size
      if (maxRows != null && written > maxRows) {
        db.features().deleteForLayer(collectionId, layer.dataLayerId, layer.layerKey)
        throw TooLargeToKeep(written.toLong())
      }
      if (at == null) at = (body["asOf"] as? JsonPrimitive)?.contentOrNull
      val next = (body["nextCursor"] as? JsonPrimitive)?.contentOrNull
      // A repeated cursor would loop forever; treat it as the end.
      if (next == null || !seen.add(next)) break
      cursor = next
    }
    db.features().deleteStaleForLayer(collectionId, layer.dataLayerId, layer.layerKey, stamp, stamp)
    return LayerPull(layer.copy(syncVersion = seeded, syncBboxJson = OfflineDownloadRules.encodeBox(bbox), syncClipFingerprint = if (access) head?.accessFingerprint ?: (if (withCollection) head?.clipFingerprint else null) else head?.clipFingerprint), written)
  }

  /**
   * Read the layer head via a cheap `delta?since=0&limit=1`, before a
   * full pull. Null when the endpoint is unavailable so the next run
   * retries a full pull + seed.
   */
  private suspend fun seedSyncVersionCursor(dataLayerId: String, layerKey: String, access: Boolean = false): LayerDeltaResponse? =
    try {
      portal.getLayerDelta(dataLayerId, layerKey, since = 0, limit = 1, access = access)
    } catch (_: Throwable) {
      rethrowIfCancelled()
      null
    }

  private suspend fun downloadPackage(
    collectionId: String,
    areaId: String,
    packageId: String,
    onProgress: (Long, Long?) -> Unit,
  ): File = withContext(Dispatchers.IO) {
    val dir = File(packageDir, collectionId).apply { mkdirs() }
    // The package id is in the name: a file another collection shares is never overwritten in place by this area's refresh.
    val target = File(dir, "$areaId.$packageId.pmtiles")
    // Written to a temp name and renamed last, so a partial download
    // never becomes the file the map reads.
    val tmp = File(dir, "$areaId.$packageId.pmtiles.part")
    tmp.outputStream().use { out -> portal.downloadOfflinePackage(collectionId, packageId, out, onProgress) }
    if (target.exists()) target.delete()
    if (!tmp.renameTo(target)) error("Could not move ${tmp.name} into place")
    target
  }

  /**
   * The map's editable layers. A data-layer item that could not be
   * fetched this time (timeout, 5xx, auth) keeps the layer rows the
   * device already has for it, with a shortfall: a weak signal must
   * not silently take a layer, its form binding and its cursor off
   * the device. Only an item the server says is gone (404) is dropped,
   * and that is reported too.
   */
  private suspend fun resolveLayers(
    collection: ItemSummary,
    map: ItemSummary?,
    priorLayers: List<LayerEntity>,
    shortfalls: MutableList<String>,
    featureCounts: MutableMap<String, Long>,
    priorLinks: List<RelatedLink>,
    links: MutableList<RelatedLink>,
    rules: MutableMap<String, JsonElement> = HashMap(),
    /** Rows saved together with the layers (see [replaceLayers]); the access answer goes in here, not to the database. */
    alongside: MutableList<FormEntity> = mutableListOf(),
    /** Whose access the answer is kept for. */
    scope: AccountScope? = null,
  ): List<LayerEntity> {
    val mapData = if (map == null) null else (map.data ?: return emptyList())
    val formBindings = collection.data?.get("formBindings") as? JsonObject
    data class Ref(val dataLayerId: String, val layerKey: String?, val mapLayerEditable: Boolean, val fromTarget: Boolean = false)
    val refs = LinkedHashMap<String, Ref>()
    // No map: the collection's own targets are its layers, each one editable as far as the layer allows.
    if (map == null) {
      for (t in collection.targets()) refs.putIfAbsent("${t.dataLayerId}:${t.layerKey.orEmpty()}", Ref(t.dataLayerId, t.layerKey, true, fromTarget = true))
    }
    for (ml in mapData?.get("layers")?.jsonArray ?: JsonArray(emptyList())) {
      val source = ml.jsonObject["source"] as? JsonObject ?: continue
      if (source["kind"]?.jsonPrimitive?.contentOrNull != "data-layer") continue
      val itemId = source["itemId"]?.jsonPrimitive?.contentOrNull ?: continue
      val key = source["layerKey"]?.jsonPrimitive?.contentOrNull
      val editable = (ml.jsonObject["interactions"] as? JsonObject)?.get("editingEnabled")?.jsonPrimitive?.booleanOrNull != false
      refs.putIfAbsent("$itemId:${key ?: ""}", Ref(itemId, key, editable))
    }
    val items = HashMap<String, ItemSummary>()
    val unreachable = HashSet<String>()
    for (id in refs.values.map { it.dataLayerId }.distinct()) {
      try {
        items[id] = portal.getItem(id)
      } catch (t: Throwable) {
        rethrowIfCancelled()
        if (t is PortalError.NotFound) {
          shortfalls += "layer ${id.take(8)}: no longer available"
        } else {
          unreachable += id
          shortfalls += "layer ${id.take(8)}: ${t.message}"
        }
      }
    }
    val out = mutableListOf<LayerEntity>()
    val seen = HashSet<String>()
    for (ref in refs.values) {
      if (ref.dataLayerId in unreachable) {
        for (prior in priorLayers.filter { it.dataLayerId == ref.dataLayerId }) {
          if (seen.add("${prior.dataLayerId}:${prior.layerKey}")) out += prior
        }
        continue
      }
      val item = items[ref.dataLayerId] ?: continue
      val data = item.data ?: continue
      if (data["version"]?.jsonPrimitive?.intOrNull != 3) continue
      val sublayers = data["layers"]?.jsonArray ?: continue
      val sub = (
        if (ref.layerKey != null) sublayers.firstOrNull { it.jsonObject["id"]?.jsonPrimitive?.contentOrNull == ref.layerKey }
        else sublayers.firstOrNull { it.jsonObject["geometryType"]?.jsonPrimitive?.contentOrNull != null }
          // A target with no key and no spatial sublayer is the data layer's first table.
          ?: if (ref.fromTarget) sublayers.firstOrNull() else null
        )?.jsonObject ?: continue
      val subId = sub["id"]?.jsonPrimitive?.contentOrNull ?: continue
      if (!seen.add("${item.id}:$subId")) continue
      // A form's own Submissions table is frozen but takes adds through a collection that targets it (the server allows the same).
      val ownFormTable = ref.fromTarget && "form-paired" in item.tags
      out += layerEntity(collection.id, item.id, sub, subId, ref.mapLayerEditable, formBindings, featureCounts, rules, ownFormTable)
    }

    // Related records: the related tables of every layer taken above come too, whole, so a parent's
    // records can be listed and added to offline. They are not on the map and are not offered on their
    // own (see RelatedLinks.withoutChildren); a child of a child is followed as far as the links go.
    for ((itemId, item) in items) {
      val sublayers = item.data?.takeIf { it["version"]?.jsonPrimitive?.intOrNull == 3 }?.get("layers") as? JsonArray ?: continue
      var added = true
      val found = RelatedLinks.fromDataLayer(itemId, sublayers)
      val kept = LinkedHashSet<RelatedLink>()
      while (added) {
        added = false
        for (link in found) {
          if ("$itemId:${link.parentLayerKey}" !in seen || link in kept) continue
          kept += link
          added = true
          if (!seen.add("$itemId:${link.childLayerKey}")) continue
          val sub = sublayers.firstOrNull { (it as? JsonObject)?.get("id")?.jsonPrimitive?.contentOrNull == link.childLayerKey } as? JsonObject ?: continue
          // A related table can be added to only where its parent can (as the web app reads it): a parent
          // the map shows for reference only offers no Add on its records either.
          val parentAddable = out.firstOrNull { it.dataLayerId == itemId && it.layerKey == link.parentLayerKey }?.addable ?: false
          out += layerEntity(collection.id, itemId, sub, link.childLayerKey, parentAddable, formBindings, featureCounts, rules)
        }
      }
      links += kept
    }
    // An item that could not be read this time keeps the links its layers came with.
    links += priorLinks.filter { it.dataLayerId in unreachable }
    // What this account may do on each layer through the collection. An answer replaces what was kept; none leaves it.
    val access = portal.getFieldAccess(collection.id)?.let { CollectionFieldAccess.decode(it) }
    if (access != null) {
      alongside += FormEntity(id = if (scope != null) CollectionFieldAccess.keyFor(collection.id, scope) else CollectionFieldAccess.key(collection.id), schemaJson = access.encode(), requiredEngineVersion = null, cachedAt = Instant.now().toString())
      for (i in out.indices) {
        val a = access.entry(out[i].dataLayerId, out[i].layerKey) ?: continue
        out[i] = out[i].copy(addable = out[i].addable && a.canAdd)
      }
    }
    return out
  }

  private suspend fun layerEntity(
    collectionId: String,
    dataLayerId: String,
    sub: JsonObject,
    subId: String,
    mapLayerEditable: Boolean,
    formBindings: JsonObject?,
    featureCounts: MutableMap<String, Long>,
    rules: MutableMap<String, JsonElement> = HashMap(),
    ownFormTable: Boolean = false,
  ): LayerEntity {
    val fields = sub["fields"] ?: JsonArray(emptyList())
    // The layer's rules, kept for the device to run its parent links (see LayerRules).
    rules[LayerRules.layerKey(dataLayerId, subId)] = sub["rules"] as? JsonArray ?: JsonArray(emptyList())
    // Stamped on the data_layer item by the import worker and the
    // housekeeping pass; absent on items it has not reached yet.
    (sub["featureCount"] as? JsonPrimitive)?.longOrNull?.let { featureCounts["$dataLayerId:$subId"] = it }
    return LayerEntity(
      collectionId = collectionId,
      dataLayerId = dataLayerId,
      layerKey = subId,
      label = sub["label"]?.jsonPrimitive?.contentOrNull ?: subId,
      geometryType = sub["geometryType"]?.jsonPrimitive?.contentOrNull,
      fieldsJson = fields.toString(),
      schemaHash = engine.schemaHash(fields),
      editingPolicy = sub["editingPolicy"]?.jsonPrimitive?.contentOrNull ?: "all-rows",
      addable = (sub["editingEnabled"]?.jsonPrimitive?.booleanOrNull != false || ownFormTable) && mapLayerEditable,
      boundFormItemId = (formBindings?.get(subId) as? JsonObject)?.get("formItemId")?.jsonPrimitive?.contentOrNull,
      // Only an explicit false refuses attachments; a missing flag means on (as the server reads it).
      attachmentsEnabled = sub["attachmentsEnabled"]?.jsonPrimitive?.booleanOrNull != false,
    )
  }

  /** Keep the collection's related links where the details sheet and the add flow read them. */
  private fun linksEntity(collectionId: String, links: List<RelatedLink>, now: String): FormEntity =
    FormEntity(id = RelatedLinks.key(collectionId), schemaJson = RelatedLinks.encode(links), requiredEngineVersion = null, cachedAt = now)

  /** Same FNV-1a fallback key as offline-download.ts `stableId`. */
  private fun stableId(f: JsonObject): String {
    val text = kotlinx.serialization.json.buildJsonObject {
      put("geometry", f["geometry"] ?: kotlinx.serialization.json.JsonNull)
      put("properties", f["properties"] ?: kotlinx.serialization.json.JsonNull)
    }.toString()
    var h = 0x811c9dc5L
    for (ch in text) {
      h = h xor ch.code.toLong()
      h = (h + ((h shl 1) + (h shl 4) + (h shl 7) + (h shl 8) + (h shl 24))) and 0xffffffffL
    }
    return "synth:" + h.toString(16).padStart(8, '0')
  }
}

/** A pick source read past the most a phone keeps; nothing of it is left behind. */
internal class TooLargeToKeep(val atLeast: Long) : IllegalStateException("layer has more than $atLeast features")
