// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
import org.gratisgis.field.feature.map.LatLon
import java.io.File

/**
 * A line or polygon that was being placed: which layer, and the vertices so far.
 * Streamed or hand placed makes no difference once saved: a resumed shape keeps every vertex.
 */
data class PlacementCheckpoint(
  val templateId: String,
  val vertices: List<LatLon>,
  /** Whether streaming was in use, so a resumed shape comes back paused and ready to carry on. */
  val streamed: Boolean,
  /**
   * Set once the shape was finished and handed to the form. It is kept until the form's draft is
   * written (the form does that when it opens), so a kill in between still has the shape.
   */
  val placedId: String? = null,
  /** The collection the layer belongs to, so the shape can be offered, and opened, from any collection. */
  val collectionId: String? = null,
  /** That collection's title as it was, for the offer's wording when it is not the one on screen. */
  val collectionName: String? = null,
  /** The class row of the Collect list the shape was started from, so the form still starts with its value. */
  val classValue: String? = null,
)

/**
 * Where an unfinished shape is kept while it is drawn, so a killed app does not lose it. There is
 * one: only one shape is ever being placed.
 */
interface PlacementCheckpoints {
  /** Keep [checkpoint], or forget the saved one when null. */
  suspend fun save(checkpoint: PlacementCheckpoint?)

  /** The saved shape, if it belongs to the signed-in account. */
  suspend fun load(): PlacementCheckpoint?

  object None : PlacementCheckpoints {
    override suspend fun save(checkpoint: PlacementCheckpoint?) = Unit
    override suspend fun load(): PlacementCheckpoint? = null
  }
}

/**
 * [PlacementCheckpoints] in one small file. [owner] names the signed-in account (null when nobody is):
 * another account's shape is never offered, and nothing is saved while nobody is signed in.
 */
class FilePlacementCheckpoints(
  private val file: File,
  private val owner: () -> String?,
  private val io: CoroutineDispatcher = Dispatchers.IO,
) : PlacementCheckpoints {

  override suspend fun save(checkpoint: PlacementCheckpoint?) = withContext(io) {
    if (checkpoint == null) {
      file.delete()
      return@withContext
    }
    val who = owner() ?: return@withContext
    val text = buildJsonObject {
      put("owner", who)
      put("template", checkpoint.templateId)
      put("streamed", checkpoint.streamed)
      checkpoint.placedId?.let { put("placedId", it) }
      checkpoint.collectionId?.let { put("collection", it) }
      checkpoint.collectionName?.let { put("collectionName", it) }
      checkpoint.classValue?.let { put("classValue", it) }
      put("vertices", JsonArray(checkpoint.vertices.map { JsonArray(listOf(JsonPrimitive(it.lat), JsonPrimitive(it.lon))) }))
    }.toString()
    // Written beside the file and moved over it, so a kill mid-write leaves the last good one.
    val tmp = File(file.parentFile, file.name + ".tmp")
    tmp.writeText(text)
    if (!tmp.renameTo(file)) {
      file.delete()
      tmp.renameTo(file)
    }
  }

  override suspend fun load(): PlacementCheckpoint? = withContext(io) {
    val who = owner() ?: return@withContext null
    if (!file.isFile) return@withContext null
    runCatching {
      val o = Json.parseToJsonElement(file.readText()) as JsonObject
      if ((o["owner"] as? JsonPrimitive)?.contentOrNull != who) return@runCatching null
      val vertices = (o["vertices"] as JsonArray).map { v ->
        val pair = v as JsonArray
        LatLon((pair[0] as JsonPrimitive).doubleOrNull!!, (pair[1] as JsonPrimitive).doubleOrNull!!)
      }
      PlacementCheckpoint(
        templateId = (o["template"] as JsonPrimitive).content,
        vertices = vertices,
        streamed = (o["streamed"] as? JsonPrimitive)?.booleanOrNull ?: false,
        placedId = (o["placedId"] as? JsonPrimitive)?.contentOrNull,
        collectionId = (o["collection"] as? JsonPrimitive)?.contentOrNull,
        collectionName = (o["collectionName"] as? JsonPrimitive)?.contentOrNull,
        classValue = (o["classValue"] as? JsonPrimitive)?.contentOrNull,
      )
    }.getOrNull()
  }
}
