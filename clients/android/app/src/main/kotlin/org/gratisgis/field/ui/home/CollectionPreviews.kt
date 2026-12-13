// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.core.network.ItemSummary
import org.gratisgis.field.core.network.PortalClient

/**
 * The map pictures on the Collections list, kept on the phone so they show offline.
 *
 * One JPEG per collection under `filesDir/collection-previews`, with a stamp beside it holding the
 * collection's `updatedAt` it was fetched for: a stamp that no longer matches means the collection
 * changed, so the picture is fetched again when there is a connection and the old one shows until
 * then. A collection the portal could not draw is remembered too (stamp, no picture), so it is not
 * asked again on every visit.
 *
 * The same folder holds the last catalogue's tags and descriptions, so the search still finds by them
 * with no connection (Room keeps only what a download needs).
 */
class CollectionPreviews(filesDir: File) {
  private val dir = File(filesDir, "collection-previews")
  private val metaFile = File(dir, "catalogue-meta.json")

  private fun image(id: String) = File(dir, "${safe(id)}.jpg")
  private fun stamp(id: String) = File(dir, "${safe(id)}.stamp")

  private fun safe(id: String) = id.filter { it.isLetterOrDigit() || it == '-' }

  /** The picture on the phone, or null. */
  suspend fun cached(id: String): Bitmap? = withContext(Dispatchers.IO) {
    val f = image(id)
    if (f.isFile) BitmapFactory.decodeFile(f.path) else null
  }

  /** True when the stored picture (or the stored "none") is for this version of the collection. */
  private fun current(item: ItemSummary): Boolean {
    val want = item.updatedAt ?: return false
    return stamp(item.id).takeIf { it.isFile }?.readText() == want
  }

  /** The picture for [item]: fetched when it is missing or out of date and [client] is given, else what is on the phone. */
  suspend fun load(item: ItemSummary, client: PortalClient?): Bitmap? = withContext(Dispatchers.IO) {
    if (client != null && !current(item)) {
      val fetched = runCatching { client.getCollectionPreview(item.id) }
      // A failed ask (offline, server busy) leaves things as they were; only an answer is stored.
      fetched.onSuccess { bytes ->
        dir.mkdirs()
        if (bytes != null && BitmapFactory.decodeByteArray(bytes, 0, bytes.size) != null) {
          image(item.id).writeBytes(bytes)
        } else {
          image(item.id).delete()
        }
        item.updatedAt?.let { stamp(item.id).writeText(it) }
      }
    }
    cached(item.id)
  }

  /** Remember the tags and descriptions of the catalogue the portal just gave. */
  suspend fun saveMeta(items: List<ItemSummary>) = withContext(Dispatchers.IO) {
    runCatching {
      dir.mkdirs()
      val o = buildJsonObject {
        for (i in items) {
          put(
            i.id,
            buildJsonObject {
              put("d", i.description ?: "")
              put("u", i.updatedAt ?: "")
              put("t", JsonArray(i.tags.map { JsonPrimitive(it) }))
            },
          )
        }
      }
      metaFile.writeText(o.toString())
    }
  }

  /** Put the remembered tags, description and version back on rows that came from the device only. */
  suspend fun withMeta(items: List<ItemSummary>): List<ItemSummary> = withContext(Dispatchers.IO) {
    val stored: JsonObject = runCatching { Json.parseToJsonElement(metaFile.readText()).jsonObject }.getOrNull()
      ?: return@withContext items
    items.map { i ->
      val m = stored[i.id] as? JsonObject ?: return@map i
      i.copy(
        description = i.description ?: (m["d"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() },
        updatedAt = i.updatedAt ?: (m["u"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() },
        tags = i.tags.ifEmpty { (m["t"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty() },
      )
    }
  }

  /** Signing out removes the pictures with the rest of the account's local state. */
  fun clear() {
    dir.deleteRecursively()
  }
}
