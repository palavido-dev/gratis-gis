// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject

/**
 * Wire shapes for the routes the field client uses. These mirror the
 * TypeScript in packages/shared-types by hand; keep them narrow (only
 * the fields the app reads, unknown keys ignored) so a server that
 * adds a field never breaks an installed app.
 */

/** `GET /api/portal-info`. Mirrors `PortalInfo` in shared-types. */
@Serializable
data class PortalInfo(
  val name: String,
  val version: String,
  val api: Api,
  val auth: Auth,
  /** Voice capture and track logging, as the portal allows them. Absent on a portal that predates the setting. */
  val fieldPolicy: FieldPolicyWire? = null,
) {
  @Serializable
  data class Api(val baseUrl: String)

  @Serializable
  data class Auth(
    val type: String,
    val issuer: String,
    /**
     * Alias of the one sign-in method people must use, when the organization requires its identity provider. Sent to the
     * sign-in page as `kc_idp_hint`. Absent from a portal that predates the setting, which signs in as it always did.
     */
    val providerOnly: String? = null,
  )

  /**
   * What the phone stored at sign-in, with only the version taken from a fresh read. The sign-in server and the rest stay
   * as they were confirmed at sign-in; the version says what the portal can do now, so an upgrade or downgrade is noticed.
   */
  fun withVersionOf(fresh: PortalInfo): PortalInfo = if (fresh.version == version) this else copy(version = fresh.version)
}

/** `GET /api/items/{id}/offline-areas`. Mirrors OfflineAreaWithPackage. */
@Serializable
data class OfflineAreasResponse(
  val areas: List<OfflineAreaWithPackage>,
  val maxTiles: Int,
)

@Serializable
data class OfflineAreaWithPackage(
  val area: OfflineArea,
  val current: OfflinePackageSummary? = null,
  val pending: OfflinePackageSummary? = null,
  val lastFailure: OfflinePackageSummary? = null,
  /** The area's other basemaps (imagery), one package each. Streets stay in [current]. */
  val extras: List<OfflinePackageSummary> = emptyList(),
)

@Serializable
data class OfflineArea(
  val id: String,
  val name: String,
  /** west, south, east, north. */
  val bbox: List<Double>,
  val minZoom: Int,
  val maxZoom: Int,
  val refreshDays: Int? = null,
  /** Other basemaps the owner built into this area. */
  val basemapIds: List<String> = emptyList(),
  /** True for an area this person chose on their own phone (listed only to them). */
  val personal: Boolean = false,
)

/** Request body of `POST /api/items/{id}/offline-requests`. */
@Serializable
data class OfflineAreaRequest(
  val name: String,
  /** west, south, east, north. */
  val bbox: List<Double>,
  val maxZoom: Int,
  val basemapIds: List<String> = emptyList(),
  /** The highest imagery detail; imagery goes deeper than the street map. Set by the client from the detail chosen. */
  val imageryMaxZoom: Int? = null,
  /** Build again even when the same box was built before. */
  val refresh: Boolean = false,
)

/**
 * Imagery detail for a detail choice. The street map stops at zoom 15 (14 standard, 15 close up) and the phone
 * enlarges it beyond that, but imagery has real detail deeper down, so close up asks for much more of it.
 * Keep in step with the iOS `OfflineImageryDetail`.
 */
object OfflineImageryDetail {
  fun forStreets(maxZoom: Int): Int = if (maxZoom >= 15) 18 else 16
}

/** Request body of `PATCH /api/items/{id}/offline-requests/{areaId}`. */
@Serializable
data class OfflineAreaRename(val name: String)

/** Response of `POST /api/items/{id}/offline-requests`. */
@Serializable
data class OfflineAreaRequestResponse(val area: OfflineAreaWithPackage)

/** Request body of `POST /api/items/{id}/offline-estimate`. */
@Serializable
data class OfflineEstimateRequest(
  val bbox: List<Double>,
  val minZoom: Int = 0,
  val maxZoom: Int,
  /** The highest imagery detail, so the size shown for each imagery basemap is for the level that will be built. */
  val imageryMaxZoom: Int? = null,
)

/** One map the person can save for a box: streets, or an imagery basemap. */
@Serializable
data class OfflineEstimateOption(
  /** The basemap item; null for the default streets map. */
  val basemapId: String? = null,
  val name: String,
  /** `vector` (streets) or `raster` (imagery). */
  val kind: String = "vector",
  val allowed: Boolean,
  val reason: String? = null,
  val tileCount: Long = 0,
  val estimatedBytes: Long = 0,
  val overLimit: Boolean = false,
  /** The source has no tiles as deep as asked, so Close up gives no sharper imagery. Absent from an older portal. */
  val detailCapped: Boolean = false,
)

/** Response of `POST /api/items/{id}/offline-estimate`. */
@Serializable
data class OfflineEstimateResponse(
  val options: List<OfflineEstimateOption>,
  /** West, south, east, north the streets file has tiles for; null when it covers everywhere or is not known. */
  val coverage: List<Double>? = null,
)

@Serializable
data class OfflinePackageSummary(
  val id: String,
  val areaId: String,
  /** The basemap item this was built from; null for the default streets map. */
  val basemapId: String? = null,
  val basemapName: String? = null,
  /** `vector` (streets) or `raster` (imagery). */
  val kind: String = "vector",
  val status: String,
  val bbox: List<Double>,
  val minZoom: Int,
  val maxZoom: Int,
  val tileCount: Long? = null,
  val sizeBytes: Long? = null,
  val error: String? = null,
  /** Imagery tiles left blank because the tile service kept failing on them. */
  val skippedTiles: Int = 0,
  /** Tiles the portal has handled so far while it builds this map; null until it reports any (or from an older portal). */
  val tilesDone: Long? = null,
  val createdAt: String,
  val startedAt: String? = null,
  val finishedAt: String? = null,
)

/** Request body of `POST .../features`. `globalId` is the client's. */
@Serializable
data class FeatureInsert(
  val globalId: String,
  val geometry: kotlinx.serialization.json.JsonElement?,
  val properties: JsonObject,
)

@Serializable
data class InsertFeaturesRequest(val features: List<FeatureInsert>)

/** Response of `POST .../features`: `globalIds` is order-aligned to the request. */
@Serializable
data class InsertFeaturesResponse(
  val inserted: Int = 0,
  val deduplicated: Int = 0,
  val globalIds: List<String> = emptyList(),
)

/** One row of `GET /api/items`. `data` is present only with `full=1`. */
@Serializable
data class ItemSummary(
  val id: String,
  val title: String,
  val type: String,
  val description: String? = null,
  val updatedAt: String? = null,
  val ownerId: String? = null,
  val data: JsonObject? = null,
  /** The item's tags, for the Collections search. Empty when the list did not carry them. */
  val tags: List<String> = emptyList(),
)

/** False for a collection that is explicitly mapless; unknown data counts as mapped. */
fun ItemSummary.hasMap(): Boolean {
  val d = data ?: return true
  val v = d["mapId"] as? kotlinx.serialization.json.JsonPrimitive ?: return false
  return v.isString && v.content.isNotEmpty()
}

/** One layer a form-first collection collects into (`data.targets[]`): a data_layer item and its sublayer key. */
data class CollectionTarget(val dataLayerId: String, val layerKey: String?)

/** The layers a form-first collection lists in `data.targets`, in order. Empty when there are none. */
fun ItemSummary.targets(): List<CollectionTarget> =
  (data?.get("targets") as? kotlinx.serialization.json.JsonArray).orEmpty().mapNotNull { t ->
    val o = t as? JsonObject ?: return@mapNotNull null
    val id = (o["dataLayerId"] as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotEmpty() }
      ?: return@mapNotNull null
    CollectionTarget(id, (o["layerKey"] as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotEmpty() })
  }

/** True when the app can open this collection: it has a map, or it lists the layers it collects into. */
fun ItemSummary.isUsable(): Boolean = hasMap() || targets().isNotEmpty()

/**
 * One observation from `GET .../layers/{key}/delta?since=N`
 * (R1-layer-delta-sync / #328). `entity` is the stable feature id
 * (`_global_id`); `kind` is create|update|delete|derive|observe.
 * `createdBy` / `createdAt` describe the entity's create observation
 * (absent from older servers). docs/sync-protocol.md.
 */
@Serializable
data class LayerDeltaChange(
  val observationId: String,
  val entity: String,
  val kind: String,
  val syncVersion: Long,
  val txTime: String? = null,
  val authorSub: String? = null,
  val createdBy: String? = null,
  val createdAt: String? = null,
  val geometry: kotlinx.serialization.json.JsonElement? = null,
  val properties: JsonObject? = null,
)

/** `nextSince` / `nextAfter` are present when `truncated`: the next
 *  request sends them back as `since` and `after`. */
@Serializable
data class LayerDeltaResponse(
  val syncVersion: Long,
  val since: Long,
  val changes: List<LayerDeltaChange> = emptyList(),
  val truncated: Boolean = false,
  val nextSince: Long? = null,
  val nextAfter: String? = null,
  /**
   * Only for a table read through its parent features under an area-limited share:
   * a hash of the parents the reader can see. A different value from the stored one
   * means a parent moved into or out of the area, or the share's area changed, which
   * a delta cannot show, so the table is pulled in full again.
   */
  val clipFingerprint: String? = null,
  /**
   * Only when the request asked for it (`access=fingerprint`): a hash of what this person may read of the layer now (an area
   * limit, own rows only, the parents of an area-limited table). A delta only reports changed rows, so a row that left the
   * person's reach never arrives as a delete; a different value from the stored one means read the layer whole.
   */
  val accessFingerprint: String? = null,
)

/** `POST /api/storage/presign-upload`. */
@Serializable
data class PresignUploadRequest(
  val kind: String,
  val contentType: String,
  val sizeBytes: Long,
)

/** The signed URL to PUT the bytes to, and where the object will be. */
@Serializable
data class PresignUploadResponse(
  val uploadUrl: String,
  val key: String,
  val publicUrl: String,
  /** The server's cap for this kind, echoed so a client can refuse early. */
  val maxBytes: Long? = null,
)

/** `POST /api/items/{id}/layers/{key}/features/{globalId}/attachments`. */
@Serializable
data class RegisterAttachmentRequest(
  val fileName: String,
  val mime: String,
  val sizeBytes: Long,
  val storageKey: String,
  val storageUrl: String,
)

/** One row of `GET .../features/{globalId}/attachments`. */
@Serializable
data class AttachmentSummary(
  val id: String,
  val fileName: String,
  val mime: String = "",
  val sizeBytes: Long = 0,
  /** The API's own URL for the object; fetching it needs the sign-in token. */
  val storageUrl: String? = null,
)

/** The portal's answer for a collection's map picture: [notModified], or the [bytes] (null when none can be drawn) with their [etag] and credit line. */
class CollectionPreview(val notModified: Boolean, val bytes: ByteArray?, val etag: String?, val attribution: String)

/** A sharing group the person is in, with the ids of the collections shared to it (`GET /api/items/collection-groups`). */
@Serializable
data class CollectionGroup(val id: String, val title: String, val itemIds: List<String> = emptyList())

@Serializable
internal data class CollectionGroupsResponse(val groups: List<CollectionGroup> = emptyList())
