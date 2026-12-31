// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject

/**
 * The names of features picked from the portal's own answer (a feature outside the downloaded area), kept on the phone so
 * a form opened offline can still say which feature was chosen. Only the reference goes to the portal; this is the one
 * place the name is kept, and only the name this person could read when they picked it (or looked it up again later).
 *
 * Kept per account (the portal and person together) in one small file, newest [CAP] names per account. A name is dropped
 * when the portal says the person can no longer read the feature, and the whole file when they sign out.
 */
class PickNames(private val file: File) {
  private val lock = Any()

  /** The name kept for [pick] under [account], or null. */
  fun recall(account: String, pick: PickAnswer.Pick): String? = synchronized(lock) {
    names(load(), account)[key(pick)]?.takeIf { it.isNotBlank() }
  }

  /** Keeps [name] for [pick] under [account] (the newest are kept when there are more than [CAP]). */
  fun remember(account: String, pick: PickAnswer.Pick, name: String) {
    if (name.isBlank() || pick.itemId.isEmpty() || pick.layerKey.isEmpty() || account.isEmpty()) return
    synchronized(lock) {
      val all = load().toMutableMap()
      val mine = LinkedHashMap(names(all.let { JsonObject(it) }, account))
      // Newest last: a name picked again moves to the end.
      mine.remove(key(pick))
      mine[key(pick)] = name
      while (mine.size > CAP) mine.remove(mine.keys.first())
      all[account] = buildJsonObject { for ((k, v) in mine) put(k, JsonPrimitive(v)) }
      save(JsonObject(all))
    }
  }

  /** Drops the name kept for [pick] under [account]. */
  fun forget(account: String, pick: PickAnswer.Pick) {
    synchronized(lock) {
      val all = load().toMutableMap()
      val mine = LinkedHashMap(names(JsonObject(all), account))
      if (mine.remove(key(pick)) == null) return
      if (mine.isEmpty()) all.remove(account) else all[account] = buildJsonObject { for ((k, v) in mine) put(k, JsonPrimitive(v)) }
      save(JsonObject(all))
    }
  }

  /** Drops every name (the person signed out). */
  fun clear() {
    synchronized(lock) { runCatching { file.delete() } }
  }

  private fun key(p: PickAnswer.Pick) = "${p.itemId}|${p.layerKey}|${p.featureId}"

  private fun names(all: JsonObject, account: String): Map<String, String> =
    (all[account] as? JsonObject)?.mapNotNull { (k, v) -> (v as? JsonPrimitive)?.contentOrNull?.let { k to it } }?.toMap().orEmpty()

  private fun load(): JsonObject =
    runCatching { Json.parseToJsonElement(file.readText()).jsonObject }.getOrDefault(JsonObject(emptyMap()))

  private fun save(all: JsonObject) {
    runCatching {
      file.parentFile?.mkdirs()
      val tmp = File(file.parentFile, file.name + ".tmp")
      tmp.writeText(all.toString())
      if (!tmp.renameTo(file)) {
        file.delete()
        tmp.renameTo(file)
      }
    }
  }

  companion object {
    /** The most names kept for one account. */
    const val CAP = 500
  }
}
