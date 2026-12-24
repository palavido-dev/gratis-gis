// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Which pick lists a collection's forms need on the device. A layer's
 * field points at one with `domain: { type: "coded-value-ref",
 * pickListItemId }` (the form generated from a layer takes it from
 * there), and a hand-built form's select question carries `pickListId`.
 * The web downloader walks the same two places (`field-runtime.tsx`).
 */
object PickListRefs {

  /** The `form` table key a downloaded pick list is kept under. */
  const val KEY_PREFIX = "picklist:"

  fun key(pickListId: String): String = KEY_PREFIX + pickListId

  /** Pick lists named by the layer's fields (the cached `fieldsJson` array). */
  fun fromFields(fieldsJson: String): Set<String> {
    val fields = runCatching { Json.parseToJsonElement(fieldsJson) }.getOrNull() as? JsonArray ?: return emptySet()
    return fields.mapNotNull { f ->
      val domain = (f as? JsonObject)?.get("domain") as? JsonObject ?: return@mapNotNull null
      if (text(domain["type"]) != "coded-value-ref") return@mapNotNull null
      text(domain["pickListItemId"])
    }.toSet()
  }

  /** Pick lists named by a form's questions, groups included. */
  fun fromQuestions(questions: JsonElement?): Set<String> {
    val out = linkedSetOf<String>()
    fun walk(el: JsonElement?) {
      for (q in (el as? JsonArray).orEmpty()) {
        val o = q as? JsonObject ?: continue
        text(o["pickListId"])?.let { out += it }
        walk(o["children"])
      }
    }
    walk(questions)
    return out
  }

  /** What the portal answered for a pick list item: its type and its data. */
  data class Fetched(val type: String, val data: JsonObject?)

  /**
   * True only for a pick list item with at least one choice. An emptied list, or an id that now names another kind of
   * item, must not be kept as a good list: it would never be asked for again and the question would stay empty.
   */
  fun usable(type: String?, data: JsonObject?): Boolean {
    if (type != "pick_list" || data == null) return false
    val entries = data["entries"] as? JsonArray ?: return false
    return entries.any { e -> text((e as? JsonObject)?.get("code")) != null }
  }

  /**
   * Fetch the lists a form needs that the phone does not hold, all at once and under one cap of [timeoutMs] for the
   * lot, so a weak signal holds the form up for four seconds and not four per list. Skipped when [online] says the
   * phone is offline. A list that cannot be had now (no signal, no access, deleted, empty, not a pick list) is left
   * missing: the form opens without it and says so. Returns how many were fetched and kept. A cancelled caller is not
   * swallowed.
   */
  suspend fun healMissing(
    ids: Set<String>,
    have: suspend (String) -> Boolean,
    fetch: suspend (String) -> Fetched?,
    store: suspend (String, JsonObject) -> Unit,
    timeoutMs: Long = 4_000,
    online: () -> Boolean = { true },
  ): Int {
    if (!online()) return 0
    val wanted = ids.filter { !have(it) }
    if (wanted.isEmpty()) return 0
    val healed = java.util.concurrent.atomic.AtomicInteger(0)
    withTimeoutOrNull(timeoutMs) {
      coroutineScope {
        for (id in wanted) {
          launch {
            val got = try {
              fetch(id)
            } catch (e: CancellationException) {
              throw e
            } catch (_: Throwable) {
              null
            } ?: return@launch
            val data = got.data
            if (!usable(got.type, data)) return@launch
            store(id, data!!)
            healed.incrementAndGet()
          }
        }
      }
    }
    return healed.get()
  }

  private fun text(el: JsonElement?): String? = (el as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}
