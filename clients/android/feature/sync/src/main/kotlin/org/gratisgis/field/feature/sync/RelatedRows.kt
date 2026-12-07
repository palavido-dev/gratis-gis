// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.JsonArray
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
  private val DATE_TIME = Regex("^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}.*")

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
   * A short label for a record: its first plain value. Skips system keys
   * (leading underscore), objects and lists (a photo list is not a
   * title) and GUIDs (the parent key is the same on every row). Null
   * when nothing fits.
   */
  fun title(properties: JsonObject): String? {
    for ((k, v) in properties) {
      if (k.startsWith("_")) continue
      val p = v as? JsonPrimitive ?: continue
      if (p is JsonNull) continue
      val s = p.content.trim()
      if (s.isEmpty() || UUID.matches(s)) continue
      return if (s.length > 60) s.take(57) + "..." else s
    }
    return null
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
    if (v is JsonArray || v is JsonObject) return v.toString()
    val p = v as JsonPrimitive
    val s = p.content
    if (s.isEmpty()) return null
    if (p.isString && DATE_TIME.matches(s)) formatDateTime(s)?.let { return it }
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
