// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapRepository

/**
 * Where a pick-a-feature question's features come from: the layer as this phone keeps it for the collection, else the
 * portal with the person's own access when there is a signal, else nowhere (the question says so plainly). The phone only
 * ever holds, or is sent, what the signed-in person may read.
 */
object PickSource {
  private val json = Json { ignoreUnknownKeys = true }

  sealed interface Search {
    /** The features of [layerKey]; [kept] is true when they came from the phone's own copy. */
    data class Found(val layerKey: String, val items: List<PickAnswer.Candidate>, val kept: Boolean) : Search

    /** The layer is not kept on this phone and the portal could not be asked. */
    data object NotAvailable : Search
  }

  /** The features to offer for [query], nearest [near] first. [online] says whether the portal can be asked. */
  suspend fun search(
    maps: MapRepository,
    collectionId: String,
    itemId: String,
    wantedKey: String?,
    query: String,
    near: LatLon?,
    online: Boolean,
  ): Search {
    val kept = maps.pickLayer(collectionId, itemId, wantedKey)
    if (kept != null && kept.hasRows) {
      return Search.Found(kept.layerKey, indexOf(maps, collectionId, itemId, kept).query(query, near), kept = true)
    }
    if (!online) return Search.NotAvailable
    // A first list (no search typed) asks for the features around the person, so it can be nearest first; if there are none
    // there, the layer's first page is used instead.
    val around = if (query.isBlank() && near != null) aroundBox(near) else null
    var answer = (if (around != null) maps.pickOnline(itemId, wantedKey, query, around) else null)?.takeIf { parseOnline(it.body, it.order).isNotEmpty() }
    answer = answer ?: maps.pickOnline(itemId, wantedKey, query) ?: return Search.NotAvailable
    val all = parseOnline(answer.body, answer.order)
    return Search.Found(answer.layerKey, PickAnswer.rank(all, "", near), kept = false)
  }

  /** `west,south,east,north` about 20 km across, around [near]. */
  internal fun aroundBox(near: LatLon): String {
    val d = 0.1
    return "${near.lon - d},${near.lat - d},${near.lon + d},${near.lat + d}"
  }

  /** Whether a layer's features can be offered now: kept on this phone with rows, or the portal can be asked. */
  suspend fun reachable(maps: MapRepository, collectionId: String, itemId: String, wantedKey: String?, online: Boolean): Boolean =
    online || maps.pickLayer(collectionId, itemId, wantedKey)?.hasRows == true

  private class Built(val writes: Long, val index: kotlinx.coroutines.Deferred<PickIndex>, var used: Long)

  /** At most this many layers' indexes are kept (the ones used last); a big layer's index is megabytes. */
  private const val KEEP = 2
  private val built = java.util.LinkedHashMap<String, Built>()
  private val builder = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.Default)
  private const val PAGE = 300
  /** A layer with at least this many features keeps showing its old list while a refreshed index is read. */
  private const val KEEP_SHOWING_FROM = 5_000
  private val showing = HashMap<String, PickIndex>()
  private var clock = 0L

  /** True while the index of this layer is being read, so the screen can say it is getting ready. */
  fun isBuilding(maps: MapRepository, collectionId: String, itemId: String, layerKey: String): Boolean = synchronized(built) {
    built["${maps.accountKey()}|$collectionId|$itemId|$layerKey"]?.index?.isCompleted == false
  }

  /**
   * The index of a kept layer: read once, a page of rows at a time, off the main thread, and kept until a write to THIS
   * layer (counted by triggers, so a sync or a send on another layer does not matter) makes it out of date. A write that
   * comes while the index is being built does not restart the build: the build finishes, then one refresh follows. The build
   * runs on its own scope, so a search typed over, or a screen left with Back, neither throws the work away nor waits for it.
   */
  private suspend fun indexOf(maps: MapRepository, collectionId: String, itemId: String, layer: MapRepository.PickLayer): PickIndex {
    val key = "${maps.accountKey()}|$collectionId|$itemId|${layer.layerKey}"
    val writes = withContext(Dispatchers.IO) { maps.featureWrites(collectionId, itemId, layer.layerKey) }
    val current = synchronized(built) {
      var have = built[key]
      // Out of date, and nothing is being built for it now: start one build, and only one.
      if (have == null || (have.writes != writes && have.index.isCompleted)) {
        // A big layer that syncs keeps showing its old list while the new index is read; a small one is read at once.
        val old = have?.index?.takeIf { it.isCompleted && !it.isCancelled }?.getCompleted()?.takeIf { it.size >= KEEP_SHOWING_FROM }
        if (old != null) showing[key] = old
        have?.index?.cancel()
        have = Built(
          writes,
          builder.async { buildIndex(maps, collectionId, itemId, layer) },
          0,
        )
        built[key] = have
      }
      have.used = ++clock
      // Keep the most recently used few; the rest are let go, and a build of one that is pushed out is stopped.
      while (built.size > KEEP) {
        val oldest = built.entries.minByOrNull { it.value.used } ?: break
        oldest.value.index.cancel()
        built.remove(oldest.key)
      }
      have
    }
    val stale = synchronized(built) { showing[key]?.takeIf { !current.index.isCompleted } }
    if (stale != null) return stale
    synchronized(built) { showing.remove(key) }
    return try {
      current.index.await()
    } catch (e: kotlinx.coroutines.CancellationException) {
      // Pushed out of the cache while this search waited: if this search itself is still wanted, read the layer for it directly.
      kotlinx.coroutines.currentCoroutineContext().ensureActive()
      buildIndex(maps, collectionId, itemId, layer)
    }
  }

  private suspend fun buildIndex(maps: MapRepository, collectionId: String, itemId: String, layer: MapRepository.PickLayer): PickIndex {
    val b = PickIndex.Builder(layer.order)
    var after = ""
    while (true) {
      val rows = maps.pickPage(collectionId, itemId, layer.layerKey, after, PAGE)
      if (rows.isEmpty()) break
      for ((id, text) in rows) b.add(id, text)
      after = rows.last().first
    }
    return b.build()
  }

  /** Forgets every index built (when the phone's copies are cleared). */
  fun forgetIndexes() = synchronized(built) {
    showing.clear()
    built.values.forEach { it.index.cancel() }
    built.clear()
  }

  /** The name of the feature a stored answer points to, or null when this person cannot read it (or it is gone). */
  suspend fun nameOf(maps: MapRepository, collectionId: String, pick: PickAnswer.Pick, online: Boolean): String? {
    if (pick.unavailable || pick.itemId.isEmpty() || pick.layerKey.isEmpty()) return null
    maps.pickRow(collectionId, pick.itemId, pick.layerKey, pick.featureId)?.let { (text, order) ->
      return localCandidate(pick.featureId, text, order)?.name
    }
    if (!online) return null
    val (body, order) = maps.pickRowOnline(pick.itemId, pick.layerKey, pick.featureId) ?: return null
    val first = ((runCatching { json.parseToJsonElement(body) }.getOrNull() as? JsonObject)?.get("features") as? JsonArray)?.firstOrNull() as? JsonObject
    return PickAnswer.label(first?.get("properties") as? JsonObject, order)
  }

  internal fun localCandidate(id: String, featureText: String, order: List<String>): PickAnswer.Candidate? {
    val feature = runCatching { json.parseToJsonElement(featureText) }.getOrNull() as? JsonObject ?: return null
    val props = feature["properties"] as? JsonObject
    return PickAnswer.Candidate(id, PickAnswer.label(props, order) ?: "", PickAnswer.representativePoint(feature["geometry"]), haystack(props))
  }

  /** What the portal answered: a search's `results` (with places) or a page's `features` (without). */
  internal fun parseOnline(body: String, order: List<String>): List<PickAnswer.Candidate> {
    val root = runCatching { json.parseToJsonElement(body) }.getOrNull() as? JsonObject ?: return emptyList()
    val out = mutableListOf<PickAnswer.Candidate>()
    for (row in (root["results"] as? JsonArray).orEmpty()) {
      val o = row as? JsonObject ?: continue
      val id = (o["id"] as? JsonPrimitive)?.contentOrNull ?: continue
      val props = o["properties"] as? JsonObject
      val point = (o["point"] as? JsonArray)?.let { p ->
        val lon = (p.getOrNull(0) as? JsonPrimitive)?.doubleOrNull
        val lat = (p.getOrNull(1) as? JsonPrimitive)?.doubleOrNull
        if (lon != null && lat != null) LatLon(lat, lon) else null
      }
      out += PickAnswer.Candidate(id, PickAnswer.label(props, order) ?: "", point, haystack(props))
    }
    for (row in (root["features"] as? JsonArray).orEmpty()) {
      val o = row as? JsonObject ?: continue
      val props = o["properties"] as? JsonObject
      val id = (o["id"] as? JsonPrimitive)?.contentOrNull ?: (props?.get("_global_id") as? JsonPrimitive)?.contentOrNull ?: continue
      out += PickAnswer.Candidate(id, PickAnswer.label(props, order) ?: "", PickAnswer.representativePoint(o["geometry"]), haystack(props))
    }
    return out
  }

  private fun haystack(props: JsonObject?): String =
    props?.entries?.filter { !it.key.startsWith("_") }?.joinToString(" ") { (it.value as? JsonPrimitive)?.contentOrNull.orEmpty() }.orEmpty()
}
