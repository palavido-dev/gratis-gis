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
import kotlinx.serialization.builtins.ListSerializer
import org.gratisgis.field.core.network.CollectionGroup
import org.gratisgis.field.core.network.ItemSummary
import org.gratisgis.field.core.network.PortalClient

/** A collection's map picture with the credit line the basemap's terms ask to be shown on it. */
class CollectionPicture(val bitmap: Bitmap, val attribution: String)

/**
 * The map pictures on the Collections list, kept on the phone so they show offline.
 *
 * One JPEG per collection under `filesDir/collection-previews`, with a small note beside it: the portal's ETag
 * for the picture, the credit line, the collection's `updatedAt` and when the portal was last asked. The portal
 * is asked again (with the ETag, so an unchanged picture costs a 304) when the collection's `updatedAt` changed
 * or the last ask is over a day old, because the picture also changes when the map or its basemap does, which
 * leave the collection untouched. A collection the portal could not draw is remembered for only 15 minutes (a
 * missing picture is worth asking about again soon: a portal upgrade, a fixed map or a tile hiccup all end it), and
 * a pull to refresh asks again for every card. Only cards on screen ask (the list is lazy);
 * nothing fetches ahead.
 *
 * The same folder holds the last catalogue's tags and descriptions, so the search still finds by them
 * with no connection (Room keeps only what a download needs).
 */
class CollectionPreviews(filesDir: File, private val now: () -> Long = System::currentTimeMillis) {
  private val dir = File(filesDir, "collection-previews")
  private val metaFile = File(dir, "catalogue-meta.json")
  private val groupsFile = File(dir, "collection-groups.json")

  /** When the person last pulled to refresh; a card whose last ask is older than this asks again. */
  @Volatile private var forceSince = 0L

  /** A pull to refresh: every card asks the portal again, whatever it remembers. */
  fun refreshRequested() {
    forceSince = now()
  }

  private fun image(id: String) = File(dir, "${safe(id)}.jpg")
  private fun note(id: String) = File(dir, "${safe(id)}.note")

  private fun safe(id: String) = id.filter { it.isLetterOrDigit() || it == '-' }

  private class Note(val etag: String?, val checked: Long, val updatedAt: String?, val attribution: String)

  private fun readNote(id: String): Note? = runCatching {
    val o = Json.parseToJsonElement(note(id).readText()).jsonObject
    Note(
      etag = (o["e"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() },
      checked = (o["c"] as? JsonPrimitive)?.contentOrNull?.toLongOrNull() ?: 0L,
      updatedAt = (o["u"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() },
      attribution = (o["a"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
    )
  }.getOrNull()

  private fun writeNote(id: String, n: Note) {
    dir.mkdirs()
    note(id).writeText(
      buildJsonObject {
        put("e", n.etag ?: "")
        put("c", n.checked.toString())
        put("u", n.updatedAt ?: "")
        put("a", n.attribution)
      }.toString(),
    )
  }

  /** The picture on the phone, or null. */
  suspend fun cached(id: String): CollectionPicture? = withContext(Dispatchers.IO) {
    val f = image(id)
    val bmp = if (f.isFile) BitmapFactory.decodeFile(f.path) else null
    bmp?.let { CollectionPicture(it, readNote(id)?.attribution.orEmpty()) }
  }

  /** The picture for [item]: the portal is asked when due and [client] is given; otherwise (or when it fails) what is on the phone. */
  suspend fun load(item: ItemSummary, client: PortalClient?): CollectionPicture? = withContext(Dispatchers.IO) {
    val known = readNote(item.id)
    val ttl = if (image(item.id).isFile) DAY_MS else NO_PICTURE_MS
    val due = known == null || known.updatedAt != item.updatedAt || now() - known.checked > ttl || known.checked < forceSince
    if (client != null && due) {
      // A failed ask (offline, server busy) leaves things as they were; only an answer is stored.
      runCatching { client.getCollectionPreview(item.id, if (image(item.id).isFile) known?.etag else null) }.onSuccess { a ->
        dir.mkdirs()
        when {
          a.notModified -> writeNote(item.id, Note(known?.etag, now(), item.updatedAt, known?.attribution.orEmpty()))
          a.bytes != null && BitmapFactory.decodeByteArray(a.bytes, 0, a.bytes!!.size) != null -> {
            image(item.id).writeBytes(a.bytes!!)
            writeNote(item.id, Note(a.etag, now(), item.updatedAt, a.attribution))
          }
          else -> {
            image(item.id).delete()
            writeNote(item.id, Note(null, now(), item.updatedAt, ""))
          }
        }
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

  /** Remember the sharing groups of the last catalogue, so the group chips show with no connection. */
  suspend fun saveGroups(groups: List<CollectionGroup>) = withContext(Dispatchers.IO) {
    runCatching {
      dir.mkdirs()
      groupsFile.writeText(Json.encodeToString(ListSerializer(CollectionGroup.serializer()), groups))
    }
  }

  suspend fun groups(): List<CollectionGroup> = withContext(Dispatchers.IO) {
    runCatching { Json.decodeFromString(ListSerializer(CollectionGroup.serializer()), groupsFile.readText()) }.getOrDefault(emptyList())
  }

  /** Signing out removes the pictures with the rest of the account's local state. */
  fun clear() {
    dir.deleteRecursively()
  }

  private companion object {
    const val DAY_MS = 24L * 60 * 60 * 1000
    const val NO_PICTURE_MS = 15L * 60 * 1000
  }
}
