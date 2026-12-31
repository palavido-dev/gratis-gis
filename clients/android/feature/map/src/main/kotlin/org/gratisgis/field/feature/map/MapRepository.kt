// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.debounce
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FeatureEntity
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.network.OfflinePackageKeys
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalError
import org.gratisgis.field.core.network.hasMap

/** Everything the map needs to draw one downloaded collection. */
data class MapContent(
  val collectionId: String,
  val title: String,
  /** Top of the render stack first. */
  val layers: List<MapLayerSpec>,
  /** GeoJSON `FeatureCollection` text per [MapLayerSpec.id]. */
  val geoJson: Map<String, String>,
  /** Prepared packages whose file is on disk. */
  val packages: List<PackageExtent>,
  val onlineBasemap: OnlineBasemap?,
  /** The id of the basemap item the web map uses, so the picker can mark it. */
  val onlineBasemapId: String? = null,
  /** The web map's item id, which keys the cached picker list. */
  val mapId: String? = null,
  /** Every basemap the org offers that the app can draw. The picker needs two or more. */
  val basemapOptions: List<BasemapOption> = emptyList(),
  /** `[west, south, east, north]` around the cached features, or around the packages. */
  val bounds: List<Double>?,
  /**
   * For a collection that is not downloaded: the portal's vector tile
   * URL template per [MapLayerSpec.id]. Its layers draw from these
   * instead of from [geoJson].
   */
  val vectorTiles: Map<String, String> = emptyMap(),
  /** True for a collection drawn from the portal only: it needs a connection. */
  val onlineOnly: Boolean = false,
  /** `[west, south, east, north]` per [MapLayerSpec.id] for an online-only collection, from the portal. */
  val layerBounds: Map<String, List<Double>> = emptyMap(),
  /**
   * Where the portal serves map fonts (`{fontstack}` and `{range}` left for MapLibre), so layer labels can
   * draw. Null when the portal is not known, and labels are then left off.
   */
  val glyphsUrl: String? = null,
)

/** A collection for the map's picker: downloaded, or (online only) drawn from the portal. */
data class MapCollection(val id: String, val title: String, val downloaded: Boolean = true)

/**
 * Reads the collection the map shows out of Room (features, layers,
 * packages) and the portal (the web map's layer order and basemap).
 * The portal part is cached under [cacheDir], so a collection opened
 * once online keeps its order and basemap when the signal drops. Never
 * throws for a missing network: the map falls back to what Room holds.
 */
class MapRepository(
  private val db: FieldDatabase,
  private val cacheDir: File,
  private val scope: () -> AccountScope?,
  private val portal: () -> PortalClient?,
) {
  private val json = Json { ignoreUnknownKeys = true }

  /** The pictures on the basemap cards in the layers sheet, kept under the cache directory. */
  val basemapPreviews: BasemapPreviews by lazy { BasemapPreviews(File(cacheDir, "basemap-previews")) }

  /** The collections this account has downloaded on this portal. */
  suspend fun downloadedCollections(): List<MapCollection> {
    val account = scope() ?: return emptyList()
    return db.collections().all()
      // A form-first collection (empty mapId) has no map to pick.
      .filter { it.downloadedAt != null && it.mapId.isNotEmpty() && account.ownsCollection(it) }
      .map { MapCollection(it.id, it.title) }
  }

  /** Collections with layers on the device but never downloaded: made ready to capture on while drawn live. */
  private suspend fun provisionedCollections(downloaded: List<MapCollection>): List<MapCollection> {
    val account = scope() ?: return emptyList()
    val have = downloaded.map { it.id }.toSet()
    return db.collections().all()
      .filter { it.id !in have && it.mapId.isNotEmpty() && account.ownsCollection(it) && db.layers().forCollection(it.id).isNotEmpty() }
      .map { MapCollection(it.id, it.title) }
  }

  /** Sign the portal's tile requests with the current session. Before the first map is made. */
  fun useTileAuth() {
    MapTileAuth.use({ portal()?.apiBaseUrl }, { portal()?.accessToken() }) { rejected -> portal()?.refreshedAccessToken(rejected) }
  }

  /**
   * What the picker offers: the downloaded collections and, when the
   * device is online, the account's other collections, which draw from
   * the portal as vector tiles (#990). A catalogue that cannot be read
   * leaves just the downloaded ones.
   */
  suspend fun pickerCollections(online: Boolean): List<MapCollection> {
    val downloaded = downloadedCollections()
    val client = portal()
    // Offline, a collection this phone was made ready to capture on (a live one the person added to)
    // still opens from Room, so a lost connection does not pull the map out from under a capture.
    if (!online || client == null) return (downloaded + provisionedCollections(downloaded)).sortedBy { it.title.lowercase() }
    val have = downloaded.map { it.id }.toSet()
    val others = withTimeoutOrNull(FETCH_TIMEOUT_MS) {
      runCatching { client.listCollections() }.getOrNull()
    }.orEmpty()
      .filter { it.id !in have && it.hasMap() }
      .map { MapCollection(it.id, it.title, downloaded = false) }
    return (downloaded + others).sortedBy { it.title.lowercase() }
  }

  /**
   * A collection that is not on the device, drawn from the portal: the
   * web map's layer order and basemap, and each layer as a vector tile
   * source. Null when the portal cannot be reached or the collection has
   * no map; the caller says so. Nothing is written to Room.
   */
  suspend fun loadOnline(collectionId: String): MapContent? = withContext(Dispatchers.IO) {
    liveOpenRefused = false
    val client = portal() ?: return@withContext null
    withTimeoutOrNull(ONLINE_LOAD_TIMEOUT_MS) {
      runCatching {
        val item = client.getItem(collectionId)
        val mapId = (item.data?.get("mapId") as? JsonPrimitive)?.contentOrNull ?: return@runCatching null
        // A map the portal did not answer for, and no saved copy of it: there is nothing to draw, and it must say so
        // (null opens the "could not load" message), not open as an empty grey map that tells the person to go online.
        val descriptor = descriptorOrNull(mapId, LIVE_FETCH_TIMEOUT_MS) ?: return@runCatching null
        val layerItems = descriptor.layers.map { it.dataLayerId }.distinct().mapNotNull { id ->
          runCatching { client.getItem(id) }.getOrNull()?.let { id to it.data }
        }.toMap()
        val local = descriptor.layers.mapNotNull { ref ->
          OnlineLayers.sublayers(ref.dataLayerId, layerItems[ref.dataLayerId]).firstOrNull { it.layerKey == ref.layerKey }
        }
        val layers = MapDescriptors.orderLayers(descriptor.layers, local)
        // What this phone captured and has not seen in the tiles: its unsent features.
        val account = scope()
        val overlay = layers.associate { spec ->
          spec.id to featureCollection(queuedInserts(account, collectionId, spec, emptySet()))
        }
        // A layer made through the API can carry no stored extent; the portal still knows it (TileJSON), so the
        // map opens on the data, not on the whole world.
        val layerBoxes = layers.mapNotNull { spec ->
          (OnlineLayers.sublayerBounds(layerItems[spec.dataLayerId], spec.layerKey)
            ?: runCatching { client.getLayerBounds(spec.dataLayerId, spec.layerKey) }.getOrNull())
            ?.let { spec.id to it }
        }.toMap()
        val bounds = OnlineLayers.union(layerBoxes.values.toList())
          ?: offlineAreas(item.data?.toString().orEmpty()).values.firstOrNull { it.bbox.size == 4 }?.bbox
        MapContent(
          collectionId = collectionId,
          title = item.title,
          layers = layers,
          geoJson = overlay,
          packages = emptyList(),
          onlineBasemap = descriptor.basemap,
          onlineBasemapId = descriptor.basemapItemId,
          mapId = mapId,
          basemapOptions = descriptor.options,
          bounds = bounds,
          vectorTiles = layers.associate { it.id to OnlineLayers.tileUrl(client.apiBaseUrl, it.dataLayerId, it.layerKey) },
          onlineOnly = true,
          layerBounds = layerBoxes,
          glyphsUrl = OnlineLayers.glyphsUrl(client.apiBaseUrl),
        )
      }.onFailure { noteRefusal(it) }.getOrNull()
    }
  }

  /**
   * True when the last [loadOnline] failed because the portal refused a read (403 or 404: the collection or its map is
   * not shared with this account), not because it did not answer. The screen then says to ask the owner for access,
   * instead of blaming the connection.
   */
  @Volatile
  var liveOpenRefused: Boolean = false
    private set

  private fun noteRefusal(e: Throwable) {
    if (e is PortalError.NotFound || (e is PortalError.Auth && e.status == 403)) liveOpenRefused = true
  }

  /**
   * Changes whenever this collection's send queue changes (a capture queued, a row sent or refused), so the map
   * can read its layers again: a send moves a feature from the queued overlay to the cached copy without any
   * screen touching it.
   */
  @OptIn(kotlinx.coroutines.FlowPreview::class)
  fun queueChanges(collectionId: String): kotlinx.coroutines.flow.Flow<List<Pair<String, String>>> =
    db.queue().observeForCollection(collectionId)
      .map { rows -> rows.map { it.id to it.syncStatus } }
      .distinctUntilChanged()
      // A drain of many rows changes the queue twice per row; read the layers once it settles.
      .debounce(300)
      // On real time: a delay inside a screen's effect follows the UI test clock, which does not run while a test polls.
      .flowOn(Dispatchers.Default)

  suspend fun load(collectionId: String): MapContent? = withContext(Dispatchers.IO) {
    val account = scope() ?: return@withContext null
    val collection = db.collections().get(collectionId)?.takeIf { account.ownsCollection(it) }
      ?: return@withContext null
    val local = db.layers().forCollection(collectionId).map {
      LocalLayer(it.dataLayerId, it.layerKey, it.label, it.geometryType)
    }
    // A form-first collection has no map (its row keeps an empty mapId): there is nothing to draw.
    if (collection.mapId.isEmpty()) return@withContext null
    val descriptor = descriptorFor(collection.mapId)
    val layers = MapDescriptors.orderLayers(descriptor.layers, local)

    val geoJson = LinkedHashMap<String, String>()
    val sampled = ArrayList<kotlinx.serialization.json.JsonElement>()
    for (spec in layers) {
      val rows = db.features().forLayer(collectionId, spec.dataLayerId, spec.layerKey)
      geoJson[spec.id] = featureCollection(withQueued(account, collectionId, spec, rows))
      if (sampled.size < BOUNDS_SAMPLE) {
        rows.take(BOUNDS_SAMPLE - sampled.size).forEach { row ->
          runCatching { json.parseToJsonElement(row.featureJson) }.getOrNull()?.let(sampled::add)
        }
      }
    }

    val areas = offlineAreas(collection.dataJson)
    val packages = db.offlinePackages().forCollection(collectionId).mapNotNull { pkg ->
      if (!File(pkg.filePath).isFile) return@mapNotNull null
      val area = areas[OfflinePackageKeys.areaOf(pkg.areaId)]?.takeIf { it.bbox.size == 4 }
      // The collection's stored copy of the area can be missing or old (the owner added the area after the last
      // full download). The file states its own box, so a package on the phone still draws.
      val own = if (area == null) PmtilesHeader.read(File(pkg.filePath)) else null
      PackageExtent(
        areaId = pkg.areaId,
        areaName = pkg.areaName,
        filePath = pkg.filePath,
        bbox = area?.bbox ?: own?.bbox ?: emptyList(),
        minZoom = area?.minZoom ?: own?.minZoom ?: 0,
        maxZoom = area?.maxZoom ?: own?.maxZoom ?: 22,
        basemapId = OfflinePackageKeys.basemapOf(pkg.areaId),
        basemapName = OfflinePackageKeys.basemapOf(pkg.areaId)?.let { id -> descriptor.options.firstOrNull { it.id == id }?.label },
      )
    }
    MapContent(
      collectionId = collectionId,
      title = collection.title,
      layers = layers,
      geoJson = geoJson,
      packages = packages,
      onlineBasemap = descriptor.basemap,
      onlineBasemapId = descriptor.basemapItemId,
      mapId = collection.mapId,
      basemapOptions = descriptor.options,
      bounds = GeoBounds.ofGeoJsonFeatures(sampled)
        ?: packages.firstOrNull { it.bbox.size == 4 }?.bbox,
      glyphsUrl = portal()?.apiBaseUrl?.let(OnlineLayers::glyphsUrl),
    )
  }

  /**
   * The box `[west, south, east, north]` around one downloaded layer's features, this phone's
   * unsent captures included, or null when it has none. Read when someone asks to zoom to the
   * layer, not when the map opens.
   */
  suspend fun layerBounds(collectionId: String, spec: MapLayerSpec): List<Double>? = withContext(Dispatchers.IO) {
    val rows = db.features().forLayer(collectionId, spec.dataLayerId, spec.layerKey)
    GeoBounds.ofGeoJsonFeatures(
      withQueued(scope(), collectionId, spec, rows).mapNotNull { runCatching { json.parseToJsonElement(it) }.getOrNull() },
    )
  }

  /**
   * The overlay of a tiled layer: this account's unsent features, and the ones cached since [since] (a
   * feature this phone sent live lands in Room), which the tiles may not show yet. Older cached rows are
   * left out, since the tiles are current by then, and nothing is deleted.
   */
  suspend fun liveOverlayGeoJson(collectionId: String, spec: MapLayerSpec, since: java.time.Instant): String =
    withContext(Dispatchers.IO) {
      val recent = db.features().forLayer(collectionId, spec.dataLayerId, spec.layerKey).filter {
        runCatching { !java.time.Instant.parse(it.cachedAt).isBefore(since) }.getOrDefault(false)
      }
      featureCollection(withQueued(scope(), collectionId, spec, recent))
    }

  /**
   * One layer's features as Feature texts, as the map draws them: the cached rows with this account's unsent
   * edits laid over them and its unsent captures added. For the "records in view" list, which reads the phone only.
   */
  suspend fun layerFeatureTexts(collectionId: String, spec: MapLayerSpec): List<String> = withContext(Dispatchers.IO) {
    withQueued(scope(), collectionId, spec, db.features().forLayer(collectionId, spec.dataLayerId, spec.layerKey))
  }

  /** One layer's current cached features, for a refresh after an edit. */
  suspend fun layerGeoJson(collectionId: String, spec: MapLayerSpec): String = withContext(Dispatchers.IO) {
    val rows = db.features().forLayer(collectionId, spec.dataLayerId, spec.layerKey)
    featureCollection(withQueued(scope(), collectionId, spec, rows))
  }

  /**
   * The layer's cached features with this account's unsent edits laid
   * over them (updates and deletes, see [QueuedEdits]) and its unsent
   * inserts added.
   */
  private suspend fun withQueued(
    account: AccountScope?,
    collectionId: String,
    spec: MapLayerSpec,
    rows: List<FeatureEntity>,
  ): List<String> {
    val mine = if (account == null) {
      emptyList()
    } else {
      db.queue().forCollection(collectionId).filter {
        it.dataLayerId == spec.dataLayerId && it.layerKey == spec.layerKey && account.ownsQueueRow(it)
      }
    }
    val cached = QueuedEdits.overlay(rows.map { it.globalId to it.featureJson }, mine)
    return cached + queuedInserts(account, collectionId, spec, rows.map { it.globalId }.toSet())
  }

  /**
   * Features captured on this device and not yet on the server, as
   * Feature texts, so a new record is on the map the moment it is
   * queued and stays there until the server copy arrives. Rejected
   * rows are left out (they wait in the Outbox for a decision), and so
   * is any row whose feature the cache already holds.
   */
  private suspend fun queuedInserts(
    account: AccountScope?,
    collectionId: String,
    spec: MapLayerSpec,
    cachedIds: Set<String>,
  ): List<String> {
    if (account == null) return emptyList()
    return db.queue().forCollection(collectionId)
      .filter {
        it.op == "insert" && it.dataLayerId == spec.dataLayerId && it.layerKey == spec.layerKey &&
          account.ownsQueueRow(it) && it.syncStatus != "rejected" && it.syncStatus != "synced" &&
          it.globalId !in cachedIds && it.geometryJson != null
      }
      .mapNotNull { QueuedEdits.featureFromInsert(it) }
  }

  private suspend fun descriptorFor(mapId: String): MapDescriptor =
    descriptorOrNull(mapId, FETCH_TIMEOUT_MS) ?: MapDescriptor(emptyList(), null, null)

  /**
   * The map and its basemap from the portal, or the copy saved on this phone when the portal did not answer in
   * [timeoutMs]; null when neither is there. Callers that must tell "no map" from "could not read it" use this.
   */
  private suspend fun descriptorOrNull(mapId: String, timeoutMs: Long): MapDescriptor? {
    val file = File(cacheDir, "map-${mapId.filter { it.isLetterOrDigit() || it == '-' }}.json")
    val client = portal()
    if (client != null) {
      val fresh = withTimeoutOrNull(timeoutMs) {
        runCatching {
          val mapItem = client.getItem(mapId)
          val (refs, basemapId) = MapDescriptors.parseMapItem(
            JsonObject(mapOf("data" to (mapItem.data ?: JsonObject(emptyMap())))),
          )
          var basemapUnread = false
          val basemap = basemapId?.let {
            runCatching {
              val item = client.getItem(it)
              MapDescriptors.parseBasemapItem(JsonObject(mapOf("data" to (item.data ?: JsonObject(emptyMap())))), it, client.apiBaseUrl)
            }.onFailure { basemapUnread = true }.getOrNull()
          }
          // A map saved with no basemap draws the portal's default one on the web, so it does here too. So does one whose
          // basemap item the portal would not give this phone (a read that failed): a plain background is worse than the
          // default. A basemap that was read and cannot be drawn here (WMS) is left as it is.
          if (basemapId == null || basemapUnread) {
            val pick = runCatching {
              MapDescriptors.defaultBasemapItem(
                client.listBasemaps().map { it.id to JsonObject(mapOf("title" to JsonPrimitive(it.title), "data" to (it.data ?: JsonObject(emptyMap())))) },
                client.apiBaseUrl,
              )
            }.getOrNull()
            if (pick != null) return@runCatching MapDescriptor(refs, pick.first, pick.second)
          }
          MapDescriptor(refs, basemapId, basemap)
        }.onFailure { noteRefusal(it) }.getOrNull()
      }
      if (fresh != null) {
        // The picker's list is read after the map is up (see refreshBasemapOptions); until then the last cached one stands.
        val withOptions = fresh.copy(options = cachedOptions(file))
        runCatching {
          cacheDir.mkdirs()
          file.writeText(MapDescriptors.encode(withOptions))
        }
        return withOptions
      }
    }
    if (!file.isFile) return null
    return runCatching { MapDescriptors.decode(json.parseToJsonElement(file.readText()).jsonObject) }.getOrNull()
  }

  /**
   * What the collection's map calls each of its layers ("Issue reports"), keyed `dataLayerId/layerKey`, read from the
   * map saved on this phone and never from the network. The data layer's own name ("Submissions") is not what the
   * map's layer list shows, so lists and the details sheet use this to say the same name the person sees on the map.
   * Empty when the collection has no saved map; a layer the map does not name is missing, and the caller falls back.
   */
  suspend fun layerNames(collectionId: String): Map<String, String> = withContext(Dispatchers.IO) {
    val mapId = db.collections().get(collectionId)?.mapId?.takeIf { it.isNotEmpty() } ?: return@withContext emptyMap()
    val file = File(cacheDir, "map-${mapId.filter { it.isLetterOrDigit() || it == '-' }}.json")
    val refs = runCatching { MapDescriptors.decode(json.parseToJsonElement(file.readText()).jsonObject).layers }.getOrDefault(emptyList())
    refs.mapNotNull { r -> r.title?.takeIf { it.isNotBlank() }?.let { "${r.dataLayerId}/${r.layerKey}" to it } }.toMap()
  }

  /**
   * The collection's layers as the map draws them (shape, colours, renderer), keyed `dataLayerId/layerKey`, from the map
   * saved on this phone and never from the network, so a list can show a record's map symbol offline.
   */
  suspend fun layerSpecs(collectionId: String): Map<String, MapLayerSpec> = withContext(Dispatchers.IO) {
    val row = db.collections().get(collectionId) ?: return@withContext emptyMap()
    val file = File(cacheDir, "map-${row.mapId.filter { it.isLetterOrDigit() || it == '-' }}.json")
    val refs = if (row.mapId.isEmpty()) emptyList()
    else runCatching { MapDescriptors.decode(json.parseToJsonElement(file.readText()).jsonObject).layers }.getOrDefault(emptyList())
    val local = db.layers().forCollection(collectionId).map { LocalLayer(it.dataLayerId, it.layerKey, it.label, it.geometryType) }
    MapDescriptors.orderLayers(refs, local).associateBy { it.id }
  }

  private fun cachedOptions(file: File): List<BasemapOption> =
    runCatching { MapDescriptors.decode(json.parseToJsonElement(file.readText()).jsonObject).options }.getOrDefault(emptyList())

  /**
   * The org's basemap library for the picker, read from the portal after the map is already showing so it
   * never delays opening it, and saved with the cached map for offline use. Null when it cannot be read.
   */
  suspend fun refreshBasemapOptions(mapId: String): List<BasemapOption>? = withContext(Dispatchers.IO) {
    val client = portal() ?: return@withContext null
    val options = withTimeoutOrNull(OPTIONS_TIMEOUT_MS) {
      runCatching {
        MapDescriptors.basemapOptions(
          client.listBasemaps().map { it.id to JsonObject(mapOf("title" to JsonPrimitive(it.title), "data" to (it.data ?: JsonObject(emptyMap())))) },
          client.apiBaseUrl,
        )
      }.getOrNull()
    } ?: return@withContext null
    val file = File(cacheDir, "map-${mapId.filter { it.isLetterOrDigit() || it == '-' }}.json")
    runCatching {
      val current = MapDescriptors.decode(json.parseToJsonElement(file.readText()).jsonObject)
      file.writeText(MapDescriptors.encode(current.copy(options = options)))
    }
    options
  }

  private data class Area(val bbox: List<Double>, val minZoom: Int, val maxZoom: Int)

  private fun offlineAreas(dataJson: String): Map<String, Area> {
    val data = runCatching { json.parseToJsonElement(dataJson).jsonObject }.getOrNull() ?: return emptyMap()
    val out = HashMap<String, Area>()
    (data["offlineAreas"] as? JsonArray).orEmpty().forEach { el ->
      val o = el as? JsonObject ?: return@forEach
      val id = (o["id"] as? JsonPrimitive)?.contentOrNull ?: return@forEach
      val bbox = (o["bbox"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.doubleOrNull } ?: return@forEach
      out[id] = Area(
        bbox = bbox,
        minZoom = (o["minZoom"] as? JsonPrimitive)?.intOrNull ?: 0,
        maxZoom = (o["maxZoom"] as? JsonPrimitive)?.intOrNull ?: 22,
      )
    }
    return out
  }

  /** A layer kept on this phone for a collection: its key, field order and whether it holds any rows. */
  data class PickLayer(val layerKey: String, val order: List<String>, val hasRows: Boolean)

  /** What the portal answered for a search of a layer that is not kept on this phone. */
  data class PickOnline(val layerKey: String, val order: List<String>, val body: String)

  /**
   * The layer [dataLayerId] of [collectionId] as this phone keeps it, or null when the collection does not keep it (or keeps
   * no rows of it). [wantedKey] names the sublayer; empty takes the first one kept. The phone only holds what the signed-in
   * person was allowed to read.
   */
  suspend fun pickLayer(collectionId: String, dataLayerId: String, wantedKey: String?): PickLayer? = withContext(Dispatchers.IO) {
    val layers = db.layers().forCollection(collectionId).filter { it.dataLayerId == dataLayerId }
    val layer = (if (wantedKey.isNullOrEmpty()) layers.firstOrNull() else layers.firstOrNull { it.layerKey == wantedKey }) ?: return@withContext null
    PickLayer(layer.layerKey, fieldNames(layer.fieldsJson), db.features().hasRows(collectionId, dataLayerId, layer.layerKey))
  }

  /** Goes up every time a row of this layer is written (an edit, a sync, a clear), so a search index knows it is out of date. */
  fun featureWrites(collectionId: String, dataLayerId: String, layerKey: String): Long =
    org.gratisgis.field.core.database.FeatureWrites.of(db, collectionId, dataLayerId, layerKey)

  /** Who the signed-in person is, for keeping what is built from their copy apart from another account's. */
  fun accountKey(): String = scope()?.let { "${it.userId}|${it.portal}" } ?: "-"

  /** The next [limit] features of a kept layer after [after] (feature id and GeoJSON text), in id order. */
  suspend fun pickPage(collectionId: String, dataLayerId: String, layerKey: String, after: String, limit: Int): List<Pair<String, String>> =
    withContext(Dispatchers.IO) {
      db.features().page(collectionId, dataLayerId, layerKey, after, limit).map { it.globalId to it.featureJson }
    }

  /** One kept feature's GeoJSON text and its layer's field order, or null when this phone does not hold it. */
  suspend fun pickRow(collectionId: String, dataLayerId: String, layerKey: String, featureId: String): Pair<String, List<String>>? = withContext(Dispatchers.IO) {
    val row = db.features().get(collectionId, dataLayerId, layerKey, featureId) ?: return@withContext null
    val layer = db.layers().forCollection(collectionId).firstOrNull { it.dataLayerId == dataLayerId && it.layerKey == layerKey }
    row.featureJson to fieldNames(layer?.fieldsJson)
  }

  /**
   * Searches the layer on the portal, with the person's own access: the response body of its search (`results`) for
   * [query], or of its first page (`features`) with no query, with the layer's field order. Null with no signal, no
   * sign-in, or when the portal refused.
   */
  suspend fun pickOnline(dataLayerId: String, wantedKey: String?, query: String, bbox: String? = null): PickOnline? = withContext(Dispatchers.IO) {
    val client = portal() ?: return@withContext null
    withTimeoutOrNull(ONLINE_LOAD_TIMEOUT_MS) {
      runCatching {
        val sub = onlineSublayer(client, dataLayerId, wantedKey) ?: return@runCatching null
        PickOnline(sub.first, sub.second, client.searchLayerFeatures(dataLayerId, sub.first, query, 50, bbox))
      }.getOrNull()
    }
  }

  /** A sublayer's key and field order from its item: the one named, else the first drawn one (as the web picks it). */
  private suspend fun onlineSublayer(client: PortalClient, dataLayerId: String, wantedKey: String?): Pair<String, List<String>>? {
    val layers = (client.getItem(dataLayerId).data?.get("layers") as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
    val pick = (if (wantedKey.isNullOrEmpty()) layers.firstOrNull { it["geometryType"] is JsonPrimitive } ?: layers.firstOrNull()
      else layers.firstOrNull { (it["id"] as? JsonPrimitive)?.contentOrNull == wantedKey }) ?: return null
    val key = (pick["id"] as? JsonPrimitive)?.contentOrNull ?: return null
    return key to fieldNames(pick["fields"]?.toString())
  }

  private fun fieldNames(fieldsJson: String?): List<String> =
    ((fieldsJson?.let { runCatching { Json.parseToJsonElement(it) }.getOrNull() }) as? JsonArray).orEmpty()
      .mapNotNull { ((it as? JsonObject)?.get("name") as? JsonPrimitive)?.contentOrNull }

  /** One feature's GeoJSON text from the portal and its layer's field order, or null when it answers no (gone, not allowed) or cannot be reached. */
  suspend fun pickRowOnline(dataLayerId: String, layerKey: String, featureId: String): Pair<String, List<String>>? = withContext(Dispatchers.IO) {
    val client = portal() ?: return@withContext null
    withTimeoutOrNull(ONLINE_LOAD_TIMEOUT_MS) {
      runCatching<Pair<String, List<String>>?> {
        val body = client.getFeaturesByEntityChecked(dataLayerId, layerKey, featureId) ?: return@runCatching null
        body to (onlineSublayer(client, dataLayerId, layerKey)?.second ?: emptyList())
      }.getOrNull()
    }
  }

  companion object {
    private const val FETCH_TIMEOUT_MS = 5_000L

    /** A live map has no saved copy to fall back on, so its map and basemap reads get longer than the quiet 5 seconds. */
    private const val LIVE_FETCH_TIMEOUT_MS = 12_000L
    private const val OPTIONS_TIMEOUT_MS = 3_000L
    private const val ONLINE_LOAD_TIMEOUT_MS = 25_000L
    private const val BOUNDS_SAMPLE = 2_000

    /** Joins stored Feature texts into one FeatureCollection without re-parsing them. */
    fun featureCollection(featureJson: List<String>): String =
      featureJson.joinToString(separator = ",", prefix = """{"type":"FeatureCollection","features":[""", postfix = "]}")
  }
}
