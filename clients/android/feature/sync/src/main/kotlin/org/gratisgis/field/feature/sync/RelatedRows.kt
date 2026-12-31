// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull

/** One related record under a feature, as the details sheet lists it. */
data class RelatedRow(
  val globalId: String,
  val properties: JsonObject,
  /** Waiting in this device's outbox. */
  val pending: Boolean = false,
)

/**
 * How related records are ordered and labelled. The same rules as the
 * web field app (apps/portal-web/src/lib/field-related.ts) and the
 * server's summary (`compareRelatedNewestFirst` in shared-types), so
 * every app agrees on which record is the latest.
 */
object RelatedRows {
  /** Rows shown under a parent before "See all". */
  const val PREVIEW = 3

  private val UUID = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

  /** Records waiting on this device first (just captured), then newest by [sortField], then by created time. */
  fun order(rows: List<RelatedRow>, sortField: String?): List<RelatedRow> {
    val byNewest = Comparator<RelatedRow> { a, b ->
      val bySort = if (sortField != null) compareNewest(a.properties[sortField], b.properties[sortField]) else 0
      if (bySort != 0) bySort else compareNewest(a.properties["_created_at"], b.properties["_created_at"])
    }
    return rows.filter { it.pending } + rows.filterNot { it.pending }.sortedWith(byNewest)
  }

  /**
   * Blanks last; numbers as numbers, largest first; two date-shaped values as moments, latest first (a `Z`
   * value and a `-05:00` one, or two sides of a daylight change, do not sort as text); anything else, or two
   * equal moments, as text, last first.
   */
  private fun compareNewest(x: Any?, y: Any?): Int {
    val px = (x as? JsonPrimitive)?.takeIf { it !is JsonNull && it.content.isNotEmpty() }
    val py = (y as? JsonPrimitive)?.takeIf { it !is JsonNull && it.content.isNotEmpty() }
    if (px == null || py == null) return if (px == null && py == null) 0 else if (px == null) 1 else -1
    val nx = if (!px.isString) px.doubleOrNull else null
    val ny = if (!py.isString) py.doubleOrNull else null
    if (nx != null && ny != null) return ny.compareTo(nx)
    val mx = moment(px.content)
    val my = moment(py.content)
    if (mx != null && my != null && mx != my) return my.compareTo(mx)
    return py.content.compareTo(px.content)
  }

  private val DATE_SHAPED = Regex("^\\d{4}-\\d{2}-\\d{2}([T ]\\d{2}:\\d{2}.*)?$")

  /**
   * The moment a date-shaped value names, in epoch milliseconds, the way `compareRelatedNewestFirst` reads
   * it with `Date.parse`: with an offset or `Z` as written, a bare day as midnight UTC, and a time with no
   * offset (an older answer) in this device's zone. Null when it is not a date.
   */
  internal fun moment(text: String): Long? {
    if (!DATE_SHAPED.matches(text)) return null
    val t = text.replace(' ', 'T')
    return runCatching { java.time.OffsetDateTime.parse(t).toInstant().toEpochMilli() }.getOrNull()
      ?: runCatching { java.time.Instant.parse(t).toEpochMilli() }.getOrNull()
      ?: runCatching { java.time.LocalDateTime.parse(t).atZone(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli() }.getOrNull()
      ?: runCatching { java.time.LocalDate.parse(t).atStartOfDay(java.time.ZoneOffset.UTC).toInstant().toEpochMilli() }.getOrNull()
  }

  /**
   * A short label for a feature or record from its own values: a field called name, title or label when
   * there is one, else the first text value. Skips system keys (leading underscore), objects and lists (a
   * photo list is not a title), numbers and yes/no values (a bare "7" names nothing) and GUIDs (the parent
   * key is the same on every row). Null when nothing fits.
   */
  fun title(properties: JsonObject, fieldsJson: String? = null): String? {
    fun usable(v: JsonElement?): String? {
      val p = v as? JsonPrimitive ?: return null
      if (p is JsonNull || !p.isString) return null
      val s = p.content.trim()
      // A date or time is an answer, not a name: it would read as a raw timestamp.
      if (s.isEmpty() || UUID.matches(s) || DATE_SHAPED.matches(s)) return null
      // The stand-in for a picture too big for this phone names nothing.
      if (org.gratisgis.field.core.engine.OversizedInline.isMarker(p)) return null
      return if (s.length > 60) s.take(57) + "..." else s
    }
    // With the layer's field list, "first" means first in the form's order (as on iOS), not the order the
    // stored JSON happens to have (the server's jsonb sorts keys by length, so it can change after a sync).
    val keys = if (fieldsJson == null) properties.keys.toList() else fieldOrder(fieldsJson, properties)
    for (k in keys) {
      if (k.lowercase() in NAME_KEYS) usable(properties[k])?.let { return it }
    }
    for (k in keys) {
      if (k.startsWith("_")) continue
      usable(properties[k])?.let { return it }
    }
    return null
  }

  /** The layer's `FeatureField[]` order, then any other property by name. */
  internal fun fieldOrder(fieldsJson: String, properties: JsonObject): List<String> {
    val declared = (runCatching { kotlinx.serialization.json.Json.parseToJsonElement(fieldsJson) }.getOrNull() as? JsonArray)
      ?.mapNotNull { ((it as? JsonObject)?.get("name") as? JsonPrimitive)?.contentOrNull }.orEmpty()
    return declared + properties.keys.filter { it !in declared }.sorted()
  }

  private val NAME_KEYS = setOf("name", "title", "label", "site_name", "sitename")

  /**
   * What a related row is called in the list: its [sortField] value when that is a date ("Nov 30, 2:40 PM",
   * through [formatMoment]), because a visit is best known by when it happened; else its own title; else the
   * record name. The table's sort field is the date field the owner picked (see related-records-design.md).
   */
  fun rowTitle(row: RelatedRow, sortField: String?, recordName: String, formatMoment: (String) -> String? = { null }): String {
    val v = sortField?.let { row.properties[it] } as? JsonPrimitive
    if (v != null && v !is JsonNull && v.isString && DATE_SHAPED.matches(v.content)) {
      formatMoment(v.content)?.let { return it }
    }
    // No usable sort date: the row's first date-shaped value, so a table whose owner set no sort field still
    // reads "Nov 30, 2:40 PM" and not whichever answer happens to come first.
    for ((k, p) in row.properties) {
      if (k.startsWith("_")) continue
      val q = p as? JsonPrimitive ?: continue
      if (q is JsonNull || !q.isString || !DATE_SHAPED.matches(q.content)) continue
      formatMoment(q.content)?.let { return it }
    }
    return title(row.properties) ?: recordName
  }

  /**
   * The line under a row's title: the summary field's value, unless the summary field is the very value the
   * title already shows (a table whose summary is its date).
   */
  fun rowSubtitle(
    row: RelatedRow,
    sortField: String?,
    summaryField: String?,
    formatMoment: (String) -> String? = { null },
  ): String? {
    if (summaryField != null && summaryField == sortField) {
      val v = row.properties[summaryField] as? JsonPrimitive
      if (v != null && v.isString && DATE_SHAPED.matches(v.content)) return null
    }
    return summary(row, summaryField, formatMoment)
  }

  /**
   * The summary field's value as one line, or null. A date with a time
   * is shown by [formatDateTime] (the device's own time); anything else
   * as it is stored.
   */
  fun summary(row: RelatedRow, summaryField: String?, formatDateTime: (String) -> String? = { null }): String? {
    val field = summaryField ?: return null
    val v = row.properties[field] ?: return null
    if (v is JsonNull) return null
    // The stand-in for a picture too big for this phone is no summary.
    if (org.gratisgis.field.core.engine.OversizedInline.containsMarker(v)) return null
    if (v is JsonArray || v is JsonObject) return v.toString()
    val p = v as JsonPrimitive
    val s = p.content
    if (s.isEmpty()) return null
    if (p.isString && DATE_SHAPED.matches(s)) formatDateTime(s)?.let { return it }
    return p.contentOrNull
  }

  /**
   * The record name as it reads after "Add": "Sampling visit" becomes
   * "sampling visit". Left as written in German, where nouns keep their
   * capital, and when the first word is an acronym ("NPDES sample").
   * Same rule as `relatedAddName` in the web app.
   */
  fun addName(recordName: String, language: String): String {
    val name = recordName.trim()
    if (name.isEmpty() || language.lowercase().startsWith("de")) return name
    val first = name.split(Regex("\\s+")).first()
    if (first.length > 1 && first == first.uppercase() && first != first.lowercase()) return name
    return name.substring(0, 1).lowercase() + name.substring(1)
  }
}
