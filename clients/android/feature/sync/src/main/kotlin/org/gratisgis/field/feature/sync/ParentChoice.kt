// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull

/**
 * Choosing the parent of a placed record when its location does not
 * decide it. A `link` layer rule fills the parent key when the point is
 * inside exactly one parent; on zero or several matches it returns a
 * `needsChoice` entry instead. Kotlin copy of
 * apps/portal-web/src/lib/parent-choice.ts; keep the two in step.
 * Design: plan/place-to-link-design.md.
 */
enum class ParentChoiceReason { None, Several, Moved }

data class ParentCandidate(
  /** The parent's key as the rule returned it (a string or a number), written back unchanged. */
  val key: JsonPrimitive,
  val label: String,
  /** Other fields the rule copies from the parent, e.g. its name. */
  val copy: Map<String, JsonElement>,
  val distanceM: Double?,
)

data class ParentChoice(
  val ruleId: String,
  val reason: ParentChoiceReason,
  /** The child field that holds the parent key. */
  val field: String,
  val candidates: List<ParentCandidate>,
)

object ParentChoices {
  /** Reads a rules result's `needsChoice`. Malformed entries are dropped so a newer server cannot break the form. */
  fun read(raw: JsonElement?): List<ParentChoice> {
    val arr = raw as? JsonArray ?: return emptyList()
    return arr.mapNotNull { item ->
      val o = item as? JsonObject ?: return@mapNotNull null
      val ruleId = (o["ruleId"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return@mapNotNull null
      val field = (o["field"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
      val reason = when ((o["reason"] as? JsonPrimitive)?.contentOrNull) {
        "several" -> ParentChoiceReason.Several
        "moved" -> ParentChoiceReason.Moved
        else -> ParentChoiceReason.None
      }
      val seen = HashSet<String>()
      val list = ArrayList<ParentCandidate>()
      for (c in (o["candidates"] as? JsonArray).orEmpty()) {
        val co = c as? JsonObject ?: continue
        val key = co["key"] as? JsonPrimitive ?: continue
        if (key is JsonNull || key.content.isEmpty() || !seen.add(key.content)) continue
        if (!key.isString && key.doubleOrNull == null) continue
        val label = (co["label"] as? JsonPrimitive)?.takeIf { it.isString }?.content?.trim().orEmpty()
        val distance = (co["distanceM"] as? JsonPrimitive)?.doubleOrNull?.takeIf { it.isFinite() && it >= 0 }
        list += ParentCandidate(
          key = key,
          label = label.ifEmpty { key.content },
          copy = (co["copy"] as? JsonObject)?.toMap().orEmpty(),
          distanceM = distance,
        )
      }
      // The engine lists candidates nearest first; re-sort only when every one has a distance.
      val ordered = if (list.isNotEmpty() && list.all { it.distanceM != null }) {
        list.sortedWith(compareBy<ParentCandidate> { it.distanceM }.thenBy { it.label })
      } else list
      ParentChoice(ruleId, reason, field, ordered)
    }
  }

  /** The properties with the chosen parent's key and its copied fields set. Never mutates. */
  fun apply(properties: Map<String, JsonElement>, choice: ParentChoice, picked: ParentCandidate): Map<String, JsonElement> =
    properties + picked.copy + (choice.field to picked.key)

  /** True when the key is still blank, so the form must ask before saving. */
  fun stillMissing(properties: Map<String, JsonElement>, choice: ParentChoice): Boolean {
    val v = properties[choice.field]
    return v == null || v is JsonNull || (v is JsonPrimitive && v.isString && v.content.isBlank())
  }

  /** "120 m" under a kilometre, else "1.4 km". The dialog shows locale units where the app has them. */
  fun distanceMetres(m: Double): String =
    if (m < 1000) "${Math.round(m)} m" else String.format(java.util.Locale.ROOT, "%.1f km", m / 1000)
}
