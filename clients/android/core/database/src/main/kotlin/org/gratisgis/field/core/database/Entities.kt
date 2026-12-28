// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey

/**
 * A data_collection the device has taken offline, plus what was
 * fetched with it. Mirrors `CachedDeployment` in offline-store.ts at
 * the level the skeleton needs; the manifest fields (partial reasons,
 * byte counts) come with the full download flow.
 */
@Entity(tableName = "collection")
data class CollectionEntity(
  @PrimaryKey val id: String,
  val title: String,
  val mapId: String,
  /** The item's `data` as sent, for the fields not modelled here. */
  val dataJson: String,
  val downloadedAt: String?,
  /**
   * The account (token `sub`) that downloaded this copy, and the portal
   * ([AccountScope.portal]) it came from. A cached collection is shown
   * only to that account on that portal, so the next person on a shared
   * device does not see the previous user's records. Null on rows from
   * before v5: nobody owns those until a download claims them.
   */
  val ownerUserId: String? = null,
  val portal: String? = null,
)

/**
 * One editable sublayer of a collection: the (dataLayerId, layerKey)
 * pair the queue and the feature cache key on, with the schema
 * snapshot that `schemaHash` was computed from.
 */
@Entity(
  tableName = "layer",
  primaryKeys = ["collectionId", "dataLayerId", "layerKey"],
  indices = [Index("collectionId")],
)
data class LayerEntity(
  val collectionId: String,
  val dataLayerId: String,
  val layerKey: String,
  val label: String,
  /** GeoJSON geometry type, or null for a table sublayer. */
  val geometryType: String?,
  /** `FeatureField[]` as JSON, the input to `feature.validate`. */
  val fieldsJson: String,
  val schemaHash: String,
  val editingPolicy: String,
  val addable: Boolean,
  val boundFormItemId: String?,
  /**
   * Layer observation-log cursor for incremental offline refresh
   * (`GET .../delta?since=N`). Null until a full GeoJSON pull seeds
   * it (or an older package predates the column). Mirrors
   * `CachedLayerSchema.syncVersion` in portal-web offline-store.
   */
  val syncVersion: Long? = null,
  /**
   * The box `[west, south, east, north]` the cached features were
   * limited to, as JSON, or null when the whole layer is cached. A
   * delta refresh uses the same box; a different box needs a new full
   * pull, because the old one may not hold the new area's features.
   */
  val syncBboxJson: String? = null,
  /**
   * For a table under an area-limited share: the hash of the parent ids
   * the server last said this reader can see (`clipFingerprint` of the
   * delta response). A delta cannot show a parent entering or leaving the
   * area, so a different value from the server means the table is pulled
   * in full again. Null for every other layer.
   */
  val syncClipFingerprint: String? = null,
  /** False only when the layer's schema says `attachmentsEnabled: false`; the server refuses uploads then. */
  @ColumnInfo(defaultValue = "1")
  val attachmentsEnabled: Boolean = true,
)

/** A cached feature. `featureJson` is the GeoJSON Feature verbatim. */
@Entity(
  tableName = "feature",
  primaryKeys = ["collectionId", "dataLayerId", "layerKey", "globalId"],
  indices = [Index("collectionId", "dataLayerId", "layerKey")],
)
data class FeatureEntity(
  val collectionId: String,
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
  val featureJson: String,
  val cachedAt: String,
)

/** What a layer's rows add up to; it changes when a row is added, removed or rewritten. */
data class FeatureSignature(val n: Int, val newest: String?, val bytes: Long?)

/** The key of a cached feature, read without its JSON. */
data class FeatureKey(val collectionId: String, val dataLayerId: String, val layerKey: String, val globalId: String)

/** A bound form's schema, fetched with the collection. */
@Entity(tableName = "form")
data class FormEntity(
  @PrimaryKey val id: String,
  val schemaJson: String,
  val requiredEngineVersion: Int?,
  val cachedAt: String,
)

/** A prepared basemap package on disk. */
@Entity(
  tableName = "offline_package",
  primaryKeys = ["collectionId", "areaId"],
)
data class OfflinePackageEntity(
  val collectionId: String,
  val areaId: String,
  val packageId: String,
  val areaName: String,
  /** Absolute path of the .pmtiles file. */
  val filePath: String,
  val sizeBytes: Long,
  val downloadedAt: String,
)

/**
 * A queued edit. Mirrors `QueueRecord` in offline-store.ts field for
 * field, because the engine bundle's `queue.*` functions take this
 * row as JSON and the drain writes back what they return. `id` is the
 * operation's id, not the feature's; see the web type's comment for
 * why that matters.
 */
@Entity(
  tableName = "queue",
  primaryKeys = ["collectionId", "id"],
  indices = [Index("collectionId"), Index("collectionId", "syncStatus")],
)
data class QueueEntity(
  val id: String,
  val collectionId: String,
  /** insert, update, delete. */
  val op: String,
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
  /** GeoJSON geometry as JSON text, or null. */
  val geometryJson: String?,
  /** Properties object as JSON text, or null for a delete. */
  val propertiesJson: String?,
  val queuedAt: String,
  val schemaHash: String,
  /** pending, syncing, synced, failed, rejected. */
  val syncStatus: String,
  /** `OfflineMessageEnvelope` as JSON text, or null. */
  val failureJson: String?,
  val lastAttemptAt: String?,
  val retryCount: Int?,
  val ownerUserId: String?,
  /**
   * The `_observation_id` the feature was read at when this edit was
   * captured, sent as `baseObservationId` on update and delete so the
   * server refuses the replay with a 409 if somebody else's edit
   * landed in between. Null for inserts and for rows queued before
   * the column existed (those replay last-writer-wins, as before).
   * Not in the web QueueRecord yet; the web PWA opts in later.
   */
  val baseObservationId: String? = null,
  /**
   * On a 409, the server's current version of the feature as JSON
   * (or the literal `null` when it was deleted in between), kept so
   * the review screen can show both sides without a network call.
   */
  val conflictCurrentJson: String? = null,
  /** The portal the row was queued against. Null on rows from before
   *  v5, which drain on whichever portal their owner signs in to. */
  val portal: String? = null,
  /**
   * Set once a drain has claimed the row: from then on the server may
   * already hold this edit, even if no answer came back. Such a row is
   * never folded into (a correction folded behind an insert that landed
   * would be dropped by the server's dedupe), and an insert is looked
   * up on the server before it is sent again. Mirrors
   * `QueueRecord.mayHaveReachedServer` in offline-store.ts.
   */
  @ColumnInfo(defaultValue = "0")
  val mayHaveReachedServer: Boolean = false,
  /**
   * What the Outbox calls this change ("Trash can"), worked out from the whole record when it was queued. An update
   * holds only the changed fields, and a record from the live map has no stored copy, so the row alone cannot name it.
   * Null when nothing names the record, and on rows from before the column existed.
   */
  val label: String? = null,
)

/**
 * An in-progress form response (A1). Not a sync queue row - drafts
 * stay on-device until a later milestone promotes them into `queue`.
 */
@Entity(
  tableName = "draft",
  indices = [Index(value = ["collectionId"]), Index(value = ["collectionId", "formId"])],
)
data class DraftEntity(
  @PrimaryKey val id: String,
  val collectionId: String,
  val formId: String,
  val layerKey: String?,
  val dataLayerId: String?,
  /** Form response object as JSON text. */
  val responseJson: String,
  val updatedAt: String,
  /** Who started the draft and on which portal; see
   *  [CollectionEntity.ownerUserId]. Null on drafts from before v5. */
  val ownerUserId: String? = null,
  val portal: String? = null,
  /** Where the record was placed (a GeoJSON geometry), so a draft
   *  reopens on the spot it was started at. Null on a draft with no
   *  place; such a draft cannot be submitted. */
  val geometryJson: String? = null,
  /** The device fix the record was placed with (the engine's JSON shape), when it was placed by GPS. */
  val gpsFixJson: String? = null,
)

/**
 * A file captured in the field and not yet on the server (A1). Mirrors
 * `PendingBlob` in offline-store.ts. The bytes live in app-private
 * storage at [filePath] (see [BlobPaths]); a row exists only until the
 * attachment is registered on the server, then both go.
 *
 * `state` is one of [BlobStates]. [storageKey] and [storageUrl] are set
 * once the bytes are in object storage, so a retry after a failed
 * registration does not upload the file again.
 */
@Entity(
  tableName = "blob",
  indices = [Index("collectionId"), Index("collectionId", "dataLayerId", "layerKey", "globalId")],
)
data class BlobEntity(
  @PrimaryKey val id: String,
  val collectionId: String,
  val dataLayerId: String,
  val layerKey: String,
  /** The feature's client-made global id, which resolves before the insert replays. */
  val globalId: String,
  /** The attachment field or form question the file belongs to. */
  val fieldKey: String?,
  val fileName: String,
  val mimeType: String,
  val sizeBytes: Long,
  /** Absolute path of the file inside app-private storage. */
  val filePath: String,
  /** Capture time, not upload time. */
  val capturedAt: String,
  val ownerUserId: String?,
  val portal: String?,
  val state: String,
  val retryCount: Int,
  val lastAttemptAt: String?,
  val storageKey: String?,
  val storageUrl: String?,
  /** The last refusal, as an `OfflineMessageEnvelope` JSON text. */
  val failureJson: String?,
  /**
   * When the bytes went to object storage. The server deletes an
   * upload nothing has claimed after 48 hours, so [storageKey] is
   * reused only while this is under [BlobStates.STORAGE_REUSE_MS] old.
   */
  val storedAt: String? = null,
)

/**
 * A recorded track (G1): one walk with the track log switched on. Kept on
 * the device; there is no server table for it yet, so it leaves as a GPX
 * file. [endedAt] is null while it is still recording.
 */
@Entity(tableName = "track", indices = [Index(value = ["startedAt"])])
data class TrackEntity(
  @PrimaryKey val id: String,
  val name: String,
  /** ISO 8601, UTC. */
  val startedAt: String,
  val endedAt: String? = null,
  val pointCount: Int = 0,
  val distanceM: Double = 0.0,
  /** Who recorded it and on which portal; see [CollectionEntity.ownerUserId]. */
  val ownerUserId: String? = null,
  val portal: String? = null,
)

/** One position of a [TrackEntity]. [source] is `device` or `external` (a Bluetooth or USB receiver). */
@Entity(
  tableName = "track_point",
  foreignKeys = [
    ForeignKey(
      entity = TrackEntity::class,
      parentColumns = ["id"],
      childColumns = ["trackId"],
      onDelete = ForeignKey.CASCADE,
    ),
  ],
  indices = [Index(value = ["trackId", "fixAtMs"])],
)
data class TrackPointEntity(
  @PrimaryKey(autoGenerate = true) val id: Long = 0,
  val trackId: String,
  val lat: Double,
  val lon: Double,
  val altitudeM: Double? = null,
  val accuracyM: Double? = null,
  val speedMps: Double? = null,
  /** Wall clock time of the fix, epoch milliseconds. */
  val fixAtMs: Long,
  val source: String,
)

/**
 * One feature this phone saved, kept after it is sent so the map can list "what I did today"
 * and zoom back to it. One row per feature: a later save replaces the earlier one, and an
 * insert stays an insert when it is edited again. [lat] and [lon] are the middle of the
 * geometry, or null for a feature with none. Rows older than [SubmissionEntity.KEEP_DAYS]
 * days are dropped.
 */
@Entity(tableName = "submission", indices = [Index(value = ["collectionId", "at"])])
data class SubmissionEntity(
  /** `collectionId|dataLayerId|layerKey|globalId`. */
  @PrimaryKey val id: String,
  val collectionId: String,
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
  /** insert, update, delete or photo (photos only added to an existing record): what the person did first today. */
  val op: String,
  /** ISO 8601, UTC: when it was last saved. */
  val at: String,
  val lat: Double? = null,
  val lon: Double? = null,
  /** Who saved it and on which portal; see [CollectionEntity.ownerUserId]. */
  val ownerUserId: String? = null,
  val portal: String? = null,
) {
  companion object {
    const val KEEP_DAYS = 30L
    const val OP_PHOTO = "photo"

    fun idOf(collectionId: String, dataLayerId: String, layerKey: String, globalId: String) =
      "$collectionId|$dataLayerId|$layerKey|$globalId"
  }
}

/**
 * A layer attachment the person deleted in the app, waiting for the portal to take the
 * delete. One row per attachment ([id] is the portal's attachment id), so deleting the
 * same photo twice queues it once. Sent by the drain with `DELETE .../attachments/{id}`:
 * a 404 counts as done, a refusal parks the row for a person. While a row is here the
 * photo is hidden from the feature's details.
 */
@Entity(tableName = "attachment_delete", indices = [Index("collectionId")])
data class AttachmentDeleteEntity(
  /** The portal's attachment id. */
  @PrimaryKey val id: String,
  val collectionId: String,
  val dataLayerId: String,
  val layerKey: String,
  val globalId: String,
  /** For the outbox and for messages; the file itself is on the portal. */
  val fileName: String,
  val mimeType: String,
  val queuedAt: String,
  val ownerUserId: String?,
  val portal: String?,
  /** pending, uploading (being sent), failed (try again later), rejected (refused for good). */
  val state: String,
  val retryCount: Int,
  val lastAttemptAt: String?,
  /** The last refusal, as an `OfflineMessageEnvelope` JSON text. */
  val failureJson: String?,
)
