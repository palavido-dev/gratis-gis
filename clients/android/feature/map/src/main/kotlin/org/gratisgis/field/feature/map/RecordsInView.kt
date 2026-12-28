// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * The part of the map on screen, as a four cornered shape (top left, top right, bottom right, bottom left), so a
 * rotated map is still answered correctly. Planar maths on longitude and latitude, which is exact enough for an area
 * the size of a phone screen.
 */
class ViewArea(val corners: List<LatLon>) {
  init {
    require(corners.size == 4) { "a view has four corners" }
  }

  val west = corners.minOf { it.lon }
  val east = corners.maxOf { it.lon }
  val south = corners.minOf { it.lat }
  val north = corners.maxOf { it.lat }

  val center: LatLon = LatLon(corners.sumOf { it.lat } / 4, corners.sumOf { it.lon } / 4)

  /**
   * Whether the box `[west, south, east, north]` touches the view. A box with no span (one point) is a point test. Uses
   * the separating axis test: the box's own axes (the envelope check) and the view's four edge normals.
   */
  fun intersects(w: Double, s: Double, e: Double, n: Double): Boolean {
    if (e < west || w > east || n < south || s > north) return false
    val boxX = doubleArrayOf(w, e, e, w)
    val boxY = doubleArrayOf(s, s, n, n)
    for (i in 0 until 4) {
      val a = corners[i]
      val b = corners[(i + 1) % 4]
      // The edge runs (dx, dy) = (lon, lat); its normal is (-dy, dx).
      val nx = -(b.lat - a.lat)
      val ny = b.lon - a.lon
      var viewMin = Double.POSITIVE_INFINITY
      var viewMax = Double.NEGATIVE_INFINITY
      for (c in corners) {
        val p = c.lon * nx + c.lat * ny
        if (p < viewMin) viewMin = p
        if (p > viewMax) viewMax = p
      }
      var boxMin = Double.POSITIVE_INFINITY
      var boxMax = Double.NEGATIVE_INFINITY
      for (k in 0 until 4) {
        val p = boxX[k] * nx + boxY[k] * ny
        if (p < boxMin) boxMin = p
        if (p > boxMax) boxMax = p
      }
      if (boxMax < viewMin || boxMin > viewMax) return false
    }
    return true
  }
}

/** One cached feature, reduced to what finding it in the view needs; the Feature text is parsed only for rows that are listed. */
class IndexedFeature(
  val layerId: String,
  val globalId: String,
  val featureJson: String,
  val west: Double,
  val south: Double,
  val east: Double,
  val north: Double,
) {
  val centerLat: Double get() = (south + north) / 2
  val centerLon: Double get() = (west + east) / 2
}

/** What a row of the "records in view" list shows and is searched by. */
data class ViewRecord(
  val layerId: String,
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
  val title: String,
  /** The first few answers other than the title, as "Label: value". */
  val extras: List<String>,
  val geometry: JsonObject?,
  val properties: JsonObject,
  /** Where the box around the record is: its middle, for the plain distance and for zooming to a point. */
  val center: LatLon,
  val bbox: List<Double>,
  /** `_edited_at`, else `_created_at`, as stored (ISO text sorts by time); null when the record has neither. */
  val edited: String?,
  /** Every answer, lower case, one string, for the search box. */
  val searchText: String,
) {
  val id: String get() = "$layerId/$globalId"
}

/** How the list is ordered. */
sealed interface ViewSort {
  /** Nearest first: to the phone when it has a fix, else to the middle of the map. */
  data object Distance : ViewSort

  /** Most recently edited (or created) first. */
  data object Edited : ViewSort

  /** By name, A to Z. */
  data object Title : ViewSort

  /** By one field's value, within each layer that has it. */
  data class Field(val name: String) : ViewSort

  companion object {
    fun encode(sort: ViewSort): String = when (sort) {
      Distance -> "distance"
      Edited -> "edited"
      Title -> "title"
      is Field -> "field:${sort.name}"
    }

    fun decode(text: String?): ViewSort = when {
      text == null -> Distance
      text == "edited" -> Edited
      text == "title" -> Title
      text.startsWith("field:") -> Field(text.removePrefix("field:"))
      else -> Distance
    }
  }
}

/**
 * "Records in view": which cached features are inside the map's current view, what each row says, and how the list is
 * searched, sorted and grouped. Pure, so it is tested without a device. Mirrors iOS.
 */
object RecordsInView {
  /** The most rows parsed and listed at once; past this the nearest are kept and the sheet says so. */
  const val MAX_ROWS = 1000

  /** How many answers a row shows under its title. */
  const val EXTRAS = 2

  private val json = Json { ignoreUnknownKeys = true }
  private val UUID = Regex("^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$")

  /** The features of one layer, as texts, indexed by their box. A feature with no usable geometry is left out (it has no place to be in view). */
  fun index(layerId: String, featureTexts: List<String>): List<IndexedFeature> = featureTexts.mapNotNull { text ->
    val el = runCatching { json.parseToJsonElement(text) }.getOrNull() as? JsonObject ?: return@mapNotNull null
    val box = GeoBounds.ofGeoJsonFeatures(listOf(el)) ?: return@mapNotNull null
    val gid = globalIdOf(el) ?: return@mapNotNull null
    IndexedFeature(layerId, gid, text, box[0], box[1], box[2], box[3])
  }

  private fun globalIdOf(feature: JsonObject): String? {
    val fromProps = ((feature["properties"] as? JsonObject)?.get("_global_id") as? JsonPrimitive)?.contentOrNull
    return fromProps?.takeIf { it.isNotBlank() } ?: (feature["id"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
  }

  /**
   * The features of [index] inside [area]. When more than [limit] are, the [limit] nearest to [around] are kept, and
   * [Found.total] still says how many there are.
   */
  fun inView(index: List<IndexedFeature>, area: ViewArea, around: LatLon, limit: Int = MAX_ROWS): Found {
    val hits = index.filter { area.intersects(it.west, it.south, it.east, it.north) }
    if (hits.size <= limit) return Found(hits, hits.size)
    val nearest = hits.sortedBy { metres(around, LatLon(it.centerLat, it.centerLon)) }.take(limit)
    return Found(nearest, hits.size)
  }

  class Found(val features: List<IndexedFeature>, val total: Int)

  /**
   * Parse one indexed feature into a row. [titleOf] is the details sheet's naming rule for the properties; a record it
   * cannot name is called [fallbackTitle] (the layer's name). [fieldsJson] is the layer's field list, which gives the
   * order and the labels of the answers shown under the title.
   */
  /** The first answers other than the title, as "Label: value", in the layer's field order. */
  fun extrasOf(props: JsonObject, fieldsJson: String?, title: String): List<String> = extrasOf(props, declaredFields(fieldsJson), title)

  private fun extrasOf(props: JsonObject, declared: List<Pair<String, String>>, title: String): List<String> {
    val order = declared.map { it.first } + (if (declared.isEmpty()) props.keys.sorted() else emptyList())
    val labels = declared.toMap()
    val extras = ArrayList<String>(EXTRAS)
    for (k in order) {
      if (extras.size >= EXTRAS) break
      if (k.startsWith("_")) continue
      val v = shown(props[k]) ?: continue
      if (v == title) continue
      extras += (labels[k]?.takeIf { it.isNotBlank() } ?: k) + ": " + v
    }
    return extras
  }

  fun record(
    f: IndexedFeature,
    dataLayerId: String,
    layerKey: String,
    fieldsJson: String?,
    fallbackTitle: String,
    titleOf: (JsonObject) -> String?,
  ): ViewRecord? {
    val el = runCatching { json.parseToJsonElement(f.featureJson) }.getOrNull() as? JsonObject ?: return null
    val props = el["properties"] as? JsonObject ?: JsonObject(emptyMap())
    val geometry = el["geometry"] as? JsonObject
    val title = titleOf(props) ?: fallbackTitle
    val declared = declaredFields(fieldsJson)
    // With a field list, only those fields speak for the record: a stray key (an import stamp, a schema version) is not
    // something its form or its details show. Without one, every value does.
    val extras = extrasOf(props, declared, title)
    fun stamp(k: String): String? = (props[k] as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.content?.takeIf { it.isNotBlank() }
    val edited = stamp("_edited_at") ?: stamp("_created_at")
    val haystack = buildString {
      append(title)
      for ((k, v) in props) {
        if (k.startsWith("_")) continue
        val s = shown(v) ?: continue
        append(' ').append(s)
      }
    }.lowercase()
    return ViewRecord(
      layerId = f.layerId,
      dataLayerId = dataLayerId,
      layerKey = layerKey,
      globalId = f.globalId,
      title = title,
      extras = extras,
      geometry = geometry,
      properties = props,
      center = LatLon(f.centerLat, f.centerLon),
      bbox = listOf(f.west, f.south, f.east, f.north),
      edited = edited,
      searchText = haystack,
    )
  }

  /**
   * The answers a bound form asks for, as a field list (`name` and `label`) in form order: what the details sheet shows
   * for a record, so a row summary never names a field the details leave out. Notes, dividers, hidden values and files
   * are not answers a row can say, and a repeating group holds a list. Null when the schema has no such question (the
   * layer's own field list is used).
   */
  fun formFields(schemaJson: String?): String? {
    val schema = runCatching { json.parseToJsonElement(schemaJson ?: return null) }.getOrNull() as? JsonObject ?: return null
    val top = schema["questions"] as? JsonArray ?: return null
    val skipped = setOf("note", "divider", "hidden", "image-display", "photo", "signature", "audio", "video", "file", "page", "group")
    val out = ArrayList<JsonElement>()
    fun walk(list: JsonArray) {
      for (el in list) {
        val q = el as? JsonObject ?: continue
        val type = (q["type"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val r = q["repeat"]
        val repeating = when {
          r == null || r is JsonNull -> false
          r is JsonPrimitive && r.booleanOrNull != null -> r.booleanOrNull == true
          r is JsonPrimitive -> r.contentOrNull != "false"
          else -> true
        }
        val children = q["children"] as? JsonArray
        if (children != null) {
          if (!repeating) walk(children)
          continue
        }
        val id = (q["id"] as? JsonPrimitive)?.contentOrNull ?: continue
        if (type in skipped) continue
        out += JsonObject(mapOf("name" to JsonPrimitive(id), "label" to JsonPrimitive((q["label"] as? JsonPrimitive)?.contentOrNull ?: id)))
      }
    }
    walk(top)
    return if (out.isEmpty()) null else JsonArray(out).toString()
  }

  /** `name` to label of each field the layer declares, in its order. */
  internal fun declaredFields(fieldsJson: String?): List<Pair<String, String>> {
    val arr = runCatching { json.parseToJsonElement(fieldsJson ?: return emptyList()) }.getOrNull() as? JsonArray ?: return emptyList()
    return arr.mapNotNull { f ->
      val o = f as? JsonObject ?: return@mapNotNull null
      val name = (o["name"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
      name to ((o["label"] as? JsonPrimitive)?.contentOrNull ?: name)
    }
  }

  /** An answer as short text, or null when it says nothing a row could show (empty, an id, a list, a nested object). */
  internal fun shown(v: JsonElement?): String? {
    val p = v as? JsonPrimitive ?: return null
    if (p is JsonNull) return null
    val s = (if (p.isString) p.content else p.booleanOrNull?.let { if (it) "Yes" else "No" } ?: p.content).trim()
    if (s.isEmpty() || UUID.matches(s)) return null
    // A date and time reads as its day; the details sheet has the rest.
    val day = Regex("^(\\d{4}-\\d{2}-\\d{2})[T ].*").matchEntire(s)?.groupValues?.get(1)
    val text = day ?: s
    return if (text.length > 40) text.take(37) + "..." else text
  }

  /** The rows that match [query] (every word must appear somewhere in the record), all of them when it is blank. */
  fun search(records: List<ViewRecord>, query: String): List<ViewRecord> {
    val words = query.lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
    if (words.isEmpty()) return records
    return records.filter { r -> words.all { it in r.searchText } }
  }

  /**
   * [records] in the order of [sort]. [distanceOf] is the distance in metres from the person (or the map's middle) to a
   * record, which the caller works out exactly for lines and shapes. Records a sort cannot place (no date, no value) go last.
   */
  fun sorted(records: List<ViewRecord>, sort: ViewSort, distanceOf: (ViewRecord) -> Double): List<ViewRecord> = when (sort) {
    ViewSort.Distance -> records.sortedBy(distanceOf)
    ViewSort.Edited -> records.sortedWith(compareBy<ViewRecord> { it.edited == null }.thenByDescending { it.edited.orEmpty() })
    ViewSort.Title -> records.sortedWith(compareBy<ViewRecord, String>(String.CASE_INSENSITIVE_ORDER) { it.title })
    is ViewSort.Field -> records.sortedWith(fieldOrder(sort.name))
  }

  private fun fieldOrder(name: String): Comparator<ViewRecord> = Comparator { a, b ->
    val x = a.properties[name]?.let(::shown)
    val y = b.properties[name]?.let(::shown)
    when {
      x == null && y == null -> 0
      x == null -> 1
      y == null -> -1
      else -> {
        val nx = x.toDoubleOrNull()
        val ny = y.toDoubleOrNull()
        if (nx != null && ny != null) nx.compareTo(ny) else String.CASE_INSENSITIVE_ORDER.compare(x, y)
      }
    }
  }

  /** The fields the list can be sorted by: those the layers declare, first seen first, internal ones left out. */
  fun sortableFields(fieldsByLayer: List<String?>, limit: Int = 12): List<Pair<String, String>> {
    val out = LinkedHashMap<String, String>()
    for (fj in fieldsByLayer) for ((name, label) in declaredFields(fj)) {
      if (!name.startsWith("_") && name !in out) out[name] = label
    }
    return out.entries.take(limit).map { it.key to it.value }
  }

  /** Rows grouped by layer, the groups in [layerOrder] and the rows inside each keeping their order. */
  fun grouped(records: List<ViewRecord>, layerOrder: List<String>): List<Pair<String, List<ViewRecord>>> {
    val by = records.groupBy { it.layerId }
    val known = layerOrder.filter { it in by }
    val rest = by.keys.filter { it !in layerOrder }
    return (known + rest).map { it to by.getValue(it) }
  }

  /** Straight line metres between two positions. */
  fun metres(a: LatLon, b: LatLon): Double {
    val dLat = Math.toRadians(b.lat - a.lat)
    val dLon = Math.toRadians(b.lon - a.lon)
    val h = sin(dLat / 2) * sin(dLat / 2) + cos(Math.toRadians(a.lat)) * cos(Math.toRadians(b.lat)) * sin(dLon / 2) * sin(dLon / 2)
    return 2 * 6_371_008.8 * asin(sqrt(minOf(1.0, h)))
  }
}
