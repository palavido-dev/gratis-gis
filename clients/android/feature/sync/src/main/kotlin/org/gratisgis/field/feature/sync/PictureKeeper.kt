// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Keeps the pictures a downloaded collection's forms show, so they show with no connection. The app supplies it; a
 * download calls [keep] once the forms are stored and a removal calls [forget]. Neither may fail the caller: a picture
 * that did not arrive is simply fetched the first time a form shows it.
 */
interface PictureKeeper {
  /** Records that [collectionId] needs [addresses] (replacing what it listed before) and fetches the ones not here yet. */
  suspend fun keep(collectionId: String, addresses: List<String>)

  /**
   * The collection is gone: its pictures go too, except the ones another downloaded collection still lists. [accountKey] is
   * the account the removal is for (see [PictureAccount]), which is not always the one signed in now.
   */
  suspend fun forget(collectionId: String, accountKey: String)
}

/** The one spelling of an account's key, so the cache and the callers of [PictureKeeper.forget] agree. */
object PictureAccount {
  fun key(userId: String, portal: String): String = "$userId|$portal"
}

/** The picture addresses a form's questions name: an image display's or hotspot's picture and each image choice's picture. */
object PictureRefs {
  fun fromQuestions(questions: JsonElement?): List<String> {
    val out = LinkedHashSet<String>()
    fun walk(list: JsonElement?) {
      for (el in (list as? JsonArray).orEmpty()) {
        val q = el as? JsonObject ?: continue
        when (str(q["type"])) {
          "image-display", "image-hotspot" -> str(q["imageUrl"])?.let { if (it.isNotBlank()) out += it }
          "sketch" -> str(q["backgroundImageUrl"])?.let { if (it.isNotBlank()) out += it }
          "image-choice" -> for (c in (q["choices"] as? JsonArray).orEmpty()) {
            (c as? JsonObject)?.let { o -> str(o["imageUrl"])?.let { if (it.isNotBlank()) out += it } }
          }
        }
        walk(q["children"])
      }
    }
    walk(questions)
    return out.toList()
  }

  private fun str(e: JsonElement?): String? = (e as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}
