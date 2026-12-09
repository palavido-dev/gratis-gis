// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.LayerEntity

/**
 * Related records: a parent feature with many child records (a site
 * with its sampling visits). A related table is a sublayer of the same
 * data layer whose `parentFkColumn` holds the parent's global id and
 * whose `parentLayerId` names the parent sublayer.
 *
 * This is the Kotlin copy of `relatedLinkOf` in
 * packages/shared-types/src/related-records.ts; keep the two in step.
 * The links of a collection are kept in the `form` table under
 * [key], as the pick lists are, so no schema migration is needed.
 */
@Serializable
data class RelatedLink(
  val dataLayerId: String,
  /** The related (child) sublayer. */
  val childLayerKey: String,
  /** The sublayer whose features the child records belong to. */
  val parentLayerKey: String,
  /** The child's column holding the parent's global id. */
  val fkColumn: String,
  /** What one child record is called, singular ("Sampling visit"); never a fixed word. */
  val recordName: String,
  /** The child table's own label ("Sampling visits"). */
  val label: String,
  /** 'delete' (default, after a warning), 'block' or 'keep'. */
  val onParentDelete: String = "delete",
  /** Newest first by this field, else by created time. */
  val sortField: String? = null,
  /** Shown under each record's title. */
  val summaryField: String? = null,
  /** The child has no geometry. */
  val isTable: Boolean = true,
)

object RelatedLinks {
  /** The `form` table key a collection's links are kept under. */
  const val KEY_PREFIX = "related:"

  fun key(collectionId: String): String = KEY_PREFIX + collectionId

  private val json = Json { ignoreUnknownKeys = true }
  private val KEY_COLUMN = Regex("^[a-zA-Z_][a-zA-Z0-9_]*$")
  private val UUID = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

  /**
   * Every related table in one data layer's `layers` array. Older
   * layers carry only `parentFkColumn`: with exactly one spatial layer
   * in the item the parent can only be that one; with several there is
   * no telling which, and the layer is treated as unlinked.
   */
  fun fromDataLayer(dataLayerId: String, sublayers: JsonArray): List<RelatedLink> {
    val layers = sublayers.mapNotNull { it as? JsonObject }
    val ids = layers.mapNotNull { text(it["id"]) }.toSet()
    val spatial = layers.filter { geometryOf(it) != null }
    return layers.mapNotNull { l ->
      val id = text(l["id"]) ?: return@mapNotNull null
      val fk = text(l["parentFkColumn"])?.takeIf { KEY_COLUMN.matches(it) } ?: return@mapNotNull null
      val parent = text(l["parentLayerId"]) ?: spatial.singleOrNull()?.let { text(it["id"]) } ?: return@mapNotNull null
      if (parent == id || parent !in ids) return@mapNotNull null
      val label = text(l["label"]) ?: id
      RelatedLink(
        dataLayerId = dataLayerId,
        childLayerKey = id,
        parentLayerKey = parent,
        fkColumn = fk,
        recordName = text(l["recordName"]) ?: label,
        label = label,
        onParentDelete = when (text(l["onParentDelete"])) {
          "block" -> "block"
          "keep" -> "keep"
          else -> "delete"
        },
        sortField = text(l["relatedSortField"]),
        summaryField = text(l["relatedSummaryField"]),
        isTable = geometryOf(l) == null,
      )
    }
  }

  fun encode(links: List<RelatedLink>): String = json.encodeToString(kotlinx.serialization.builtins.ListSerializer(RelatedLink.serializer()), links)

  fun decode(text: String?): List<RelatedLink> =
    if (text.isNullOrBlank()) emptyList()
    else runCatching { json.decodeFromString(kotlinx.serialization.builtins.ListSerializer(RelatedLink.serializer()), text) }.getOrDefault(emptyList())

  /** The related tables under [parentLayerKey] of [dataLayerId], in layer order. */
  fun childrenOf(links: List<RelatedLink>, dataLayerId: String, parentLayerKey: String): List<RelatedLink> =
    links.filter { it.dataLayerId == dataLayerId && it.parentLayerKey == parentLayerKey }

  /** The link that makes [layerKey] a related table, or null when it is not one. */
  fun parentLinkOf(links: List<RelatedLink>, dataLayerId: String, layerKey: String): RelatedLink? =
    links.firstOrNull { it.dataLayerId == dataLayerId && it.childLayerKey == layerKey }

  /**
   * A parent key in the one spelling the server stores: trimmed, braces
   * stripped and lowercased when it is a GUID (ArcGIS writes
   * `{ABC-...}`). Anything else is left as it is.
   */
  fun normalizeKey(value: String): String {
    val bare = value.trim().removeSurrounding("{", "}")
    return if (UUID.matches(bare)) bare.lowercase() else value
  }

  /**
   * [parentId] as the text a LIKE search for its records looks for: the server's spelling with braces
   * gone (a stored `{ABC...}` still contains it; LIKE ignores ASCII case), and `%`, `_` and `\` escaped.
   */
  fun likeText(parentId: String): String =
    normalizeKey(parentId).trim().removeSurrounding("{", "}").replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")

  /** True when [properties] point at [parentId] through [link]. */
  fun belongsTo(properties: JsonObject, link: RelatedLink, parentId: String): Boolean {
    val v = (properties[link.fkColumn] as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.contentOrNull ?: return false
    return normalizeKey(v) == normalizeKey(parentId)
  }

  /** True when [layer] is a related table of its collection: it is added from its parent, never on its own. */
  fun isChild(links: List<RelatedLink>, layer: LayerEntity): Boolean =
    links.any { it.dataLayerId == layer.dataLayerId && it.childLayerKey == layer.layerKey }

  /** [layers] without the related tables: the layers a person adds to on their own. */
  fun withoutChildren(layers: List<LayerEntity>, links: List<RelatedLink>): List<LayerEntity> =
    if (links.isEmpty()) layers else layers.filterNot { isChild(links, it) }

  /**
   * The related tables whose records go with a deleted feature of [layerKey]: every rule but `keep`. A
   * `block` table is included too, so its records are counted and the delete is refused with the reason.
   */
  fun cascadesFrom(links: List<RelatedLink>, dataLayerId: String, layerKey: String): List<RelatedLink> =
    childrenOf(links, dataLayerId, layerKey).filter { it.onParentDelete != "keep" }

  /** The links as the engine's `queue.waitsForParent` reads them: which column of which child table names the parent. */
  fun parentKeyLinks(links: List<RelatedLink>): kotlinx.serialization.json.JsonArray =
    kotlinx.serialization.json.buildJsonArray {
      for (l in links) add(
        kotlinx.serialization.json.buildJsonObject {
          put("dataLayerId", JsonPrimitive(l.dataLayerId))
          put("childLayerKey", JsonPrimitive(l.childLayerKey))
          put("fkColumn", JsonPrimitive(l.fkColumn))
        },
      )
    }

  /** The links stored for [collectionId] by the last download or provision; none when it was never taken. */
  suspend fun load(db: FieldDatabase, collectionId: String): List<RelatedLink> =
    decode(db.forms().get(key(collectionId))?.schemaJson)

  private fun text(el: JsonElement?): String? =
    (el as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }

  private fun geometryOf(l: JsonObject): String? = text(l["geometryType"])
}
