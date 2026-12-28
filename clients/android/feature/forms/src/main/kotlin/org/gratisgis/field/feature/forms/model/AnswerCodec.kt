// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import java.util.Locale

/**
 * Kotlin values to the JSON the engine expects in a `Response`, and
 * back to text for a control. It only translates shapes. A text box
 * holding "abc" in a number question is stored as the string "abc" and
 * the engine's `form.validate` says "Expected a number."; the codec
 * never decides that.
 */
object AnswerCodec {

  /** Text typed into a single-value control. Blank means no answer (null). */
  fun fromText(kind: QuestionKind, text: String): JsonElement? {
    val t = text.trim()
    if (t.isEmpty()) return null
    return when (kind) {
      QuestionKind.INTEGER -> t.toLongOrNull()?.let { JsonPrimitive(it) } ?: JsonPrimitive(t)
      QuestionKind.NUMBER -> numberOrNull(t)?.let { JsonPrimitive(it) } ?: JsonPrimitive(t)
      else -> JsonPrimitive(text)
    }
  }

  private fun numberOrNull(t: String): Number? {
    t.toLongOrNull()?.let { return it }
    val d = t.toDoubleOrNull() ?: return null
    return if (d.isNaN() || d.isInfinite()) null else d
  }

  /**
   * A number picked on a slider, a rating, a likert or an NPS scale. A whole value is stored as a whole
   * number, so a 1 to 5 rating reads `4` and not `4.0`. Null clears the answer.
   */
  fun fromNumber(value: Double?): JsonElement? {
    if (value == null || value.isNaN() || value.isInfinite()) return null
    return if (value == Math.rint(value) && Math.abs(value) < 9e15) JsonPrimitive(value.toLong()) else JsonPrimitive(value)
  }

  /** A stored number answer, or null when there is none (or it is not a number). */
  fun toNumber(el: JsonElement?): Double? = (el as? JsonPrimitive)?.takeIf { !it.isString }?.contentOrNull?.toDoubleOrNull()

  /**
   * A ticked consent box: `{ acknowledged: true, at }` with the moment it was ticked as an ISO instant, as
   * the web stores it. Unticked is `{ acknowledged: false }`.
   */
  fun acknowledge(
    checked: Boolean,
    /** The words shown with the box, kept with the stamp so a later edit of the text cannot change what was agreed to. */
    body: String? = null,
    agreeLabel: String? = null,
    now: java.time.Instant = java.time.Instant.now(),
  ): JsonElement =
    if (checked) {
      kotlinx.serialization.json.JsonObject(
        buildMap {
          put("acknowledged", JsonPrimitive(true))
          put("at", JsonPrimitive(now.truncatedTo(java.time.temporal.ChronoUnit.MILLIS).toString()))
          if (body != null) put("body", JsonPrimitive(body))
          if (agreeLabel != null) put("agreeLabel", JsonPrimitive(agreeLabel))
        },
      )
    } else {
      kotlinx.serialization.json.JsonObject(mapOf("acknowledged" to JsonPrimitive(false)))
    }

  /** Whether a stored consent answer is ticked. */
  fun toAcknowledged(el: JsonElement?): Boolean =
    ((el as? kotlinx.serialization.json.JsonObject)?.get("acknowledged") as? JsonPrimitive)?.booleanOrNull == true

  /** When a stored consent answer was ticked (the stored text), or null. */
  fun acknowledgedAt(el: JsonElement?): String? =
    ((el as? kotlinx.serialization.json.JsonObject)?.get("at") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

  /**
   * The parts of a name or an address as `{ part: text }`, the web's shape. A part left empty is left
   * out, and no parts at all means no answer (null).
   */
  fun fromParts(parts: Map<String, String>): JsonElement? {
    val kept = parts.filterValues { it.isNotEmpty() }
    if (kept.isEmpty()) return null
    return kotlinx.serialization.json.JsonObject(kept.mapValues { JsonPrimitive(it.value) })
  }

  /** A stored name or address as `{ part: text }`. */
  fun toParts(el: JsonElement?): Map<String, String> =
    (el as? kotlinx.serialization.json.JsonObject)
      ?.mapNotNull { (k, v) -> (v as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.let { k to it } }
      ?.toMap()
      .orEmpty()

  /**
   * A grid answer as it is stored: an object of row id to that row's value (a column's value as text, or a rating as a
   * whole number, a list or an object of cells). Rows the person never touched are absent, and a row with nothing is taken
   * out. Clearing the last row leaves `{}`, as the web does, so a grid that was answered and cleared reads the same on every
   * surface.
   */
  fun fromRows(rows: Map<String, JsonElement>): JsonElement = kotlinx.serialization.json.JsonObject(rows)

  /** A stored grid answer as row id to value, every key kept (also a row the form no longer has). */
  fun toRows(el: JsonElement?): Map<String, JsonElement> =
    (el as? kotlinx.serialization.json.JsonObject)?.filterValues { it !is JsonNull && !(it is JsonPrimitive && it.isString && it.content.isEmpty()) }.orEmpty()

  fun fromBoolean(value: Boolean?): JsonElement? = value?.let { JsonPrimitive(it) }

  fun fromChoice(value: String?): JsonElement? = value?.let { JsonPrimitive(it) }

  fun fromChoices(values: List<String>): JsonElement? =
    if (values.isEmpty()) null else JsonArray(values.map { JsonPrimitive(it) })

  /** Blob ids from the camera lane, in capture order. */
  fun fromBlobIds(ids: List<String>): JsonElement? =
    if (ids.isEmpty()) null else JsonArray(ids.map { JsonPrimitive(it) })

  /**
   * A location answer, `{ lat, lng }`. Text that is not a number is kept
   * as typed so the engine's `form.validate` says "Expected a location."
   * Both boxes empty means no answer (null).
   */
  fun geopoint(latText: String, lngText: String): JsonElement? {
    val lat = latText.trim()
    val lng = lngText.trim()
    if (lat.isEmpty() && lng.isEmpty()) return null
    fun part(t: String): JsonElement = t.toDoubleOrNull()?.takeIf { it.isFinite() }?.let { JsonPrimitive(it) } ?: JsonPrimitive(t)
    return kotlinx.serialization.json.JsonObject(mapOf("lat" to part(lat), "lng" to part(lng)))
  }

  /** A location answer as the text of its two boxes. */
  fun geopointText(el: JsonElement?): Pair<String, String> {
    val o = el as? kotlinx.serialization.json.JsonObject ?: return "" to ""
    return toText(o["lat"]) to toText(o["lng"])
  }

  /** `YYYY-MM-DD`. */
  fun date(year: Int, month: Int, day: Int): JsonElement =
    JsonPrimitive(String.format(Locale.ROOT, "%04d-%02d-%02d", year, month, day))

  /** `HH:MM`. */
  fun time(hour: Int, minute: Int): JsonElement = JsonPrimitive(String.format(Locale.ROOT, "%02d:%02d", hour, minute))

  /** `YYYY-MM-DDTHH:MM`, local wall-clock, no zone. */
  fun dateTime(date: String, time: String): JsonElement = JsonPrimitive("${date}T$time")

  /**
   * `YYYY-MM-DDTHH:MM:00-05:00`: the picked local wall-clock time with the
   * zone's offset on that date, so the stored answer names one moment.
   * A time that does not exist (a spring-forward gap) moves forward, as
   * java.time resolves it.
   */
  fun dateTimeWithOffset(date: String, time: String, zone: java.time.ZoneId = java.time.ZoneId.systemDefault()): JsonElement {
    val local = runCatching { java.time.LocalDateTime.parse("${date}T${time.take(5)}") }.getOrNull()
      ?: return dateTime(date, time)
    return JsonPrimitive(local.atZone(zone).toOffsetDateTime().format(OFFSET_FORMAT))
  }

  /**
   * The local date and time (`YYYY-MM-DD`, `HH:MM`) a stored date-and-time
   * answer shows in [zone]. A value with no offset (answered before offsets
   * were stamped) is shown as written.
   */
  fun localDateTimeParts(value: String, zone: java.time.ZoneId = java.time.ZoneId.systemDefault()): Pair<String, String> {
    // A day stored before the field had a time is that day at midnight.
    if (Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(value)) return value to "00:00"
    val odt = runCatching { java.time.OffsetDateTime.parse(value) }.getOrNull()
    if (odt == null) return value.substringBefore('T', "") to value.substringAfter('T', "").take(5)
    val local = odt.atZoneSameInstant(zone).toLocalDateTime()
    return local.toLocalDate().toString() to String.format(Locale.ROOT, "%02d:%02d", local.hour, local.minute)
  }

  private val OFFSET_FORMAT = java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:00xxx", Locale.ROOT)

  fun toText(el: JsonElement?): String = when (el) {
    null, JsonNull -> ""
    is JsonPrimitive -> el.contentOrNull.orEmpty()
    is JsonArray -> el.joinToString(", ") { toText(it) }
    else -> el.toString()
  }

  fun toBoolean(el: JsonElement?): Boolean? = (el as? JsonPrimitive)?.booleanOrNull

  fun toChoices(el: JsonElement?): List<String> =
    (el as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull } ?: emptyList()

  fun toBlobIds(el: JsonElement?): List<String> = toChoices(el)
}
