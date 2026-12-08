// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.scan

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.feature.capture.VertexEdit
import org.gratisgis.field.feature.map.QueuedEdits
import org.gratisgis.field.feature.sync.RelatedRows

/** One feature a scanned code belongs to. */
data class AssetHit(
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
  val layerLabel: String,
  /** A name for the feature in a list, or the layer's name when nothing in it reads as one. */
  val title: String,
  /** Where to zoom to: the point, or the middle of a line or polygon's vertices. Null for a table row. */
  val lat: Double?,
  val lon: Double?,
)

/** What a scan found in the collection on the map. */
sealed interface LookupResult {
  data class Found(val hits: List<AssetHit>) : LookupResult

  /** Downloaded, but nothing carries this code. */
  data object NotFound : LookupResult

  /** The collection is not on the phone and the portal cannot be asked (no signal, or its layers were never fetched). */
  data object NotDownloaded : LookupResult

  /** The collection is looked up on the portal, and the portal did not answer. */
  data object Unavailable : LookupResult
}

/**
 * Scan to find: a code read from an asset tag is matched against the barcode questions of the
 * collection's forms, over the copy on the phone (with its unsent edits laid over), so it works
 * with no signal. Pure matching rules live here too so they can be tested without a database.
 */
object AssetLookup {
  private val json = Json { ignoreUnknownKeys = true }

  /** The ids of a form schema's barcode questions, including those in plain groups; a repeating group's are left out (many values per record). */
  fun barcodeQuestionIds(schema: JsonObject): List<String> {
    val out = mutableListOf<String>()
    fun walk(list: JsonArray) {
      for (el in list) {
        val q = el as? JsonObject ?: continue
        val type = (q["type"] as? JsonPrimitive)?.contentOrNull
        val id = (q["id"] as? JsonPrimitive)?.contentOrNull
        val repeat = q["repeat"].let { it != null && it !is JsonNull && !(it is JsonPrimitive && it.contentOrNull == "false") }
        if (type == "barcode" && id != null) out += id
        if (!repeat) (q["children"] as? JsonArray)?.let(::walk)
      }
    }
    (schema["questions"] as? JsonArray)?.let(::walk)
    return out
  }

  /**
   * Whether a stored value is the scanned code. Ignores spaces at the ends and letter case (labels are typed by
   * hand as often as scanned), and treats a UPC-A code and its EAN-13 form (the same digits behind a leading zero)
   * as one, because scanners disagree about which of the two they report.
   */
  fun same(stored: String, scanned: String): Boolean {
    val a = stored.trim()
    val b = scanned.trim()
    if (a.isEmpty() || b.isEmpty()) return false
    if (a.equals(b, ignoreCase = true)) return true
    fun digits(s: String) = s.all { it in '0'..'9' }
    if (digits(a) && digits(b)) {
      if (a.length == 13 && b.length == 12 && a[0] == '0' && a.substring(1) == b) return true
      if (b.length == 13 && a.length == 12 && b[0] == '0' && b.substring(1) == a) return true
    }
    return false
  }

  /** Whether [properties] hold [scanned] in any of the barcode [questionIds]. */
  fun matches(properties: JsonObject, questionIds: List<String>, scanned: String): Boolean =
    questionIds.any { id ->
      val v = properties[id] as? JsonPrimitive
      v != null && v !is JsonNull && same(v.content, scanned)
    }

  /** The middle of a geometry's vertices, as latitude and longitude, or null with none. */
  fun center(geometry: JsonObject?): Pair<Double, Double>? {
    val vertices = VertexEdit.of(geometry)?.vertices.orEmpty()
    if (vertices.isEmpty()) return null
    return vertices.sumOf { it.lat } / vertices.size to vertices.sumOf { it.lon } / vertices.size
  }

  /**
   * Whether the quick text prefilter on the stored JSON can be trusted for [code]. JSON writes a quote,
   * a backslash or a control character differently from the code itself, so such a code reads every row instead.
   */
  fun canPrefilter(code: String): Boolean = code.none { it == '"' || it == '\\' || it.code < 0x20 || it.code > 0x7e }

  /**
   * The text to look for in stored JSON before the exact check. A 13-digit code with a leading zero is also how a
   * UPC-A code can be reported, so it is searched without the zero: that finds the record whichever form it stores
   * (the 13-digit one contains the 12-digit one).
   */
  fun searchText(code: String): String =
    if (code.length == 13 && code.all { it in '0'..'9' } && code[0] == '0') code.drop(1) else code

  /** [code] with LIKE's own characters escaped (the query declares `\` as the escape). */
  fun likeEscaped(code: String): String = code.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")

  /** One feature of a portal search answer, as a feature JSON the matching code reads. */
  data class LiveResult(val globalId: String, val featureJson: String)

  /** The features in a `features-search` answer: `results[]` with `id`, `properties` and `point` (`[lon, lat]`). */
  fun liveResults(body: String): List<LiveResult> {
    val results = runCatching { (json.parseToJsonElement(body) as? JsonObject)?.get("results") as? JsonArray }.getOrNull() ?: return emptyList()
    return results.mapNotNull { el ->
      val o = el as? JsonObject ?: return@mapNotNull null
      val id = (o["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
      val props = o["properties"] as? JsonObject ?: return@mapNotNull null
      val point = o["point"] as? JsonArray
      val geometry: kotlinx.serialization.json.JsonElement = if (point != null && point.size == 2) {
        JsonObject(mapOf("type" to JsonPrimitive("Point"), "coordinates" to point))
      } else {
        JsonNull
      }
      LiveResult(id, JsonObject(mapOf("type" to JsonPrimitive("Feature"), "geometry" to geometry, "properties" to props)).toString())
    }
  }

  suspend fun find(app: FieldApplication, collectionId: String, scanned: String): LookupResult = withContext(Dispatchers.IO) {
    val code = scanned.trim()
    val account = app.accountScope()
    val collection = app.db.collections().get(collectionId)
    if (account == null || collection == null || !account.ownsCollection(collection)) return@withContext LookupResult.NotDownloaded
    // A collection drawn live has its layers and forms on the phone (made ready each time its map opens) but not its
    // features: the portal is asked, which also applies the person's own scope. A downloaded one is searched here.
    val live = collection.downloadedAt == null
    val client = app.portal
    if (live && (client == null || !app.connectivity.online.value || app.db.layers().forCollection(collectionId).isEmpty())) {
      return@withContext LookupResult.NotDownloaded
    }
    val queue = app.db.queue().forCollection(collectionId).filter { account.ownsQueueRow(it) }
    val hits = mutableListOf<AssetHit>()
    val mapNames = app.mapRepository.layerNames(collectionId)
    for (layer in app.db.layers().forCollection(collectionId)) {
      val formId = layer.boundFormItemId ?: continue
      val layerName = mapNames["${layer.dataLayerId}/${layer.layerKey}"] ?: layer.label
      val form = app.db.forms().get(formId) ?: continue
      val ids = runCatching { barcodeQuestionIds(json.parseToJsonElement(form.schemaJson) as JsonObject) }.getOrDefault(emptyList())
      if (ids.isEmpty()) continue
      val rowsByFeature = queue.filter { it.dataLayerId == layer.dataLayerId && it.layerKey == layer.layerKey }.groupBy { it.globalId }
      val cached = when {
        live -> emptyList()
        canPrefilter(code) -> app.db.features().forLayerMentioning(collectionId, layer.dataLayerId, layer.layerKey, likeEscaped(searchText(code)))
        else -> app.db.features().forLayer(collectionId, layer.dataLayerId, layer.layerKey)
      }
      val seen = HashSet<String>()
      fun consider(featureJson: String?, globalId: String) {
        if (featureJson == null || !seen.add(globalId)) return
        val applied = QueuedEdits.apply(featureJson, rowsByFeature[globalId].orEmpty().sortedBy { it.queuedAt })
        val text = (applied as? QueuedEdits.Applied.Feature)?.featureJson ?: return
        val feature = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return
        val props = feature["properties"] as? JsonObject ?: return
        if (!matches(props, ids, code)) return
        val at = center(feature["geometry"] as? JsonObject)
        hits += AssetHit(layer.dataLayerId, layer.layerKey, globalId, layerName, RelatedRows.title(props, layer.fieldsJson) ?: layerName, at?.first, at?.second)
      }
      for (row in cached) consider(row.featureJson, row.globalId)
      if (live && client != null) {
        val body = try {
          client.findByCode(layer.dataLayerId, layer.layerKey, code, ids, collectionId)
        } catch (e: kotlinx.coroutines.CancellationException) {
          throw e
        } catch (e: Throwable) {
          return@withContext LookupResult.Unavailable
        }
        for (hit in liveResults(body)) {
          // The portal's copy, with this phone's unsent edits over it (a delete hides it).
          consider(hit.featureJson, hit.globalId)
        }
      }
      // A feature this phone added, or whose code it just changed, is only in the queue.
      for ((globalId, rows) in rowsByFeature) {
        if (globalId in seen || rows.none { it.propertiesJson?.contains(searchText(code), ignoreCase = true) == true || !canPrefilter(code) }) continue
        val base = app.db.features().get(collectionId, layer.dataLayerId, layer.layerKey, globalId)?.featureJson
          ?: rows.firstOrNull { it.op == "insert" && it.syncStatus != "rejected" }
            ?.let { QueuedEdits.featureFromInsert(it, allowNoGeometry = layer.geometryType == null) }
        consider(base, globalId)
      }
    }
    if (hits.isEmpty()) LookupResult.NotFound else LookupResult.Found(hits.sortedWith(compareBy({ it.layerLabel }, { it.title })))
  }
}
