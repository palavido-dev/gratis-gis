// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.feature.map.QueuedEdits
import org.gratisgis.field.feature.sync.CollectionFieldAccess
import org.gratisgis.field.feature.sync.RelatedLink
import org.gratisgis.field.feature.sync.RelatedLinks
import org.gratisgis.field.feature.sync.RelatedRow
import org.gratisgis.field.feature.sync.RelatedRows

/** One related table under a feature, as its details sheet shows it. */
data class RelatedSection(
  val link: RelatedLink,
  /** Ordered: this device's unsent records first, then newest first. */
  val rows: List<RelatedRow>,
  /** How many there are, unsent ones included. */
  val count: Int,
  /** The portal stopped counting: there are at least [count]. */
  val capped: Boolean = false,
  /** The person may add a record here. */
  val canAdd: Boolean,
  /** The portal could not be read for a collection that is not downloaded: only unsent records show. */
  val unavailable: Boolean = false,
)

/**
 * The related records of one feature. A downloaded collection lists them from Room with this device's
 * unsent edits laid over; a collection drawn live from the portal asks the portal's related summary (the
 * same one the web field app uses) and adds this device's unsent records on top.
 */
class RelatedSectionsLoader(private val app: FieldApplication) {
  private val json = Json { ignoreUnknownKeys = true }

  suspend fun load(ref: FeatureRef, account: AccountScope): List<RelatedSection> = withContext(Dispatchers.IO) {
    val links = RelatedLinks.childrenOf(RelatedLinks.load(app.db, ref.collectionId), ref.dataLayerId, ref.layerKey)
    if (links.isEmpty()) return@withContext emptyList()
    val queue = app.db.queue().forCollection(ref.collectionId).filter(account::ownsQueueRow)
    val row = app.db.collections().get(ref.collectionId)
    val downloaded = row != null && row.downloadedAt != null && account.ownsCollection(row)
    val live = if (downloaded) null else fetchLive(ref)
    // What the portal last said this person may add (null: it did not say, so the layer's own setting rules).
    val access = CollectionFieldAccess.load(app.db, ref.collectionId, account)
    links.map { link ->
      // A related table's form opens on its own screen; a related point is placed on the map at the GPS fix,
      // else on its parent, and can be moved there. A related line or polygon is not added from here yet.
      val childLayer = app.db.layers().get(ref.collectionId, link.dataLayerId, link.childLayerKey)
        ?.takeIf { it.geometryType == null || org.gratisgis.field.feature.map.GeometryKind.from(it.geometryType) == org.gratisgis.field.feature.map.GeometryKind.Point }
      val mine = queue.filter { it.dataLayerId == link.dataLayerId && it.layerKey == link.childLayerKey }
      val pending = unsentInserts(mine, link, ref.globalId)
      val pendingIds = pending.map { it.globalId }.toSet()
      if (downloaded) {
        val edits = mine.filter(QueuedEdits::counts).groupBy { it.globalId }
        // Only the rows that mention the parent's key are read, then checked exactly.
        val rows = app.db.features().forLayerMentioning(ref.collectionId, link.dataLayerId, link.childLayerKey, RelatedLinks.likeText(ref.globalId))
          .filter { it.globalId !in pendingIds }
          .mapNotNull { f ->
            val text = edits[f.globalId]?.let { e ->
              when (val a = QueuedEdits.apply(f.featureJson, e.sortedBy { it.queuedAt })) {
                is QueuedEdits.Applied.Feature -> a.featureJson
                QueuedEdits.Applied.Deleted -> null
              }
            } ?: if (f.globalId in edits) null else f.featureJson
            text?.let { rowOf(f.globalId, it) }
          }
          .filter { RelatedLinks.belongsTo(it.properties, link, ref.globalId) }
        val all = RelatedRows.order(pending + rows, link.sortField)
        RelatedSection(link, all, all.size, canAdd = childLayer?.addable == true && access?.entry(link.dataLayerId, link.childLayerKey)?.canAdd != false)
      } else {
        val entry = (live?.get("related") as? JsonArray)?.mapNotNull { it as? JsonObject }
          ?.firstOrNull { text(it["layerId"]) == link.childLayerKey }
        if (live != null && entry == null) {
          // The portal leaves out a related table this person may not read.
          return@map null
        }
        val fromPortal = (entry?.get("latest") as? JsonArray).orEmpty().mapNotNull { r ->
          val o = r as? JsonObject ?: return@mapNotNull null
          val id = text(o["id"]) ?: return@mapNotNull null
          if (id in pendingIds) null else RelatedRow(id, o["properties"] as? JsonObject ?: JsonObject(emptyMap()))
        }.filterNot { r -> mine.any { it.globalId == r.globalId && it.op == "delete" && QueuedEdits.counts(it) } }
        val portalCount = (entry?.get("count") as? JsonPrimitive)?.intOrNull ?: fromPortal.size
        val all = RelatedRows.order(pending + fromPortal, link.sortField)
        RelatedSection(
          link = link,
          rows = all,
          count = portalCount + pending.size,
          capped = (entry?.get("countCapped") as? JsonPrimitive)?.booleanOrNull == true,
          canAdd = childLayer?.addable == true && (entry == null || (entry["canAdd"] as? JsonPrimitive)?.booleanOrNull != false),
          unavailable = live == null,
        )
      }
    }.filterNotNull()
  }

  /**
   * Every record this device added under [ref] and has not sent yet, found straight from the queue by its
   * link to the parent, whatever the sheet loaded. A live (not downloaded) parent whose related summary
   * could not be read still has them.
   */
  suspend fun unsentChildren(ref: FeatureRef, account: AccountScope): List<Pair<RelatedLink, String>> = withContext(Dispatchers.IO) {
    val links = RelatedLinks.childrenOf(RelatedLinks.load(app.db, ref.collectionId), ref.dataLayerId, ref.layerKey)
    if (links.isEmpty()) return@withContext emptyList()
    val queue = app.db.queue().forCollection(ref.collectionId).filter(account::ownsQueueRow)
    links.flatMap { link ->
      val mine = queue.filter { it.dataLayerId == link.dataLayerId && it.layerKey == link.childLayerKey }
      unsentInserts(mine, link, ref.globalId).map { link to it.globalId }
    }
  }

  /** Records this device added under the parent and has not sent yet (a refused one is in the Outbox, not here). */
  private fun unsentInserts(rows: List<QueueEntity>, link: RelatedLink, parentId: String): List<RelatedRow> =
    rows.filter { it.op == "insert" && it.syncStatus != "rejected" && it.syncStatus != "synced" }
      .mapNotNull { r ->
        val props = r.propertiesJson?.let { runCatching { json.parseToJsonElement(it) as? JsonObject }.getOrNull() } ?: return@mapNotNull null
        if (!RelatedLinks.belongsTo(props, link, parentId)) return@mapNotNull null
        RelatedRow(r.globalId, props, pending = true)
      }

  private fun rowOf(globalId: String, featureJson: String): RelatedRow? {
    val f = runCatching { json.parseToJsonElement(featureJson) as? JsonObject }.getOrNull() ?: return null
    return RelatedRow(globalId, f["properties"] as? JsonObject ?: return null)
  }

  /** The portal's related summary, or null offline or when it does not answer. */
  private suspend fun fetchLive(ref: FeatureRef): JsonObject? {
    if (!app.connectivity.online.value) return null
    val client = app.portal ?: return null
    return try {
      // The summary returns at most 20 records per table; the count is the whole.
      client.getRelated(ref.dataLayerId, ref.layerKey, ref.globalId, latest = 20, dataCollectionId = ref.collectionId)
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (e: Throwable) {
      null
    }
  }

  private fun text(el: kotlinx.serialization.json.JsonElement?): String? =
    (el as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull?.takeIf { it.isNotEmpty() }
}
