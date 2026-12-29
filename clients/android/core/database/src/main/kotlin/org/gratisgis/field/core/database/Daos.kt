// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import androidx.room.Upsert
import kotlinx.coroutines.flow.Flow

@Dao
interface CollectionDao {
  @Upsert suspend fun upsert(row: CollectionEntity)
  @Query("SELECT * FROM collection WHERE id = :id") suspend fun get(id: String): CollectionEntity?
  @Query("SELECT * FROM collection ORDER BY title") suspend fun all(): List<CollectionEntity>
  @Query("SELECT * FROM collection ORDER BY title") fun observeAll(): Flow<List<CollectionEntity>>
  @Query("DELETE FROM collection WHERE id = :id") suspend fun delete(id: String)
}

@Dao
interface LayerDao {
  @Upsert suspend fun upsertAll(rows: List<LayerEntity>)
  @Query("SELECT * FROM layer WHERE collectionId = :collectionId") suspend fun forCollection(collectionId: String): List<LayerEntity>
  @Query("SELECT * FROM layer WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey")
  suspend fun get(collectionId: String, dataLayerId: String, layerKey: String): LayerEntity?
  @Query("DELETE FROM layer WHERE collectionId = :collectionId") suspend fun deleteForCollection(collectionId: String)
  @Query("DELETE FROM layer WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey")
  suspend fun delete(collectionId: String, dataLayerId: String, layerKey: String)
  /** How many collections still hold this sublayer. */
  @Query("SELECT COUNT(*) FROM layer WHERE dataLayerId = :dataLayerId AND layerKey = :layerKey") suspend fun holders(dataLayerId: String, layerKey: String): Int
}

@Dao
interface FeatureDao {
  @Insert(onConflict = OnConflictStrategy.REPLACE) suspend fun insertAll(rows: List<FeatureEntity>)
  /** Every cached feature of one sublayer, for the map to draw. */
  @Query("SELECT * FROM feature WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey")
  suspend fun forLayer(collectionId: String, dataLayerId: String, layerKey: String): List<FeatureEntity>
  /**
   * The cached features of one sublayer whose JSON mentions [text] anywhere (SQLite LIKE, case-insensitive
   * for ASCII). A first cut for a related table's records under one parent: the parent's GUID is in the
   * key column, so this leaves a handful of rows for the caller to check exactly, without reading every
   * row of a large table into memory on each tap.
   */
  @Query(
    "SELECT * FROM feature WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey " +
      "AND featureJson LIKE '%' || :text || '%' ESCAPE '\\'",
  )
  suspend fun forLayerMentioning(collectionId: String, dataLayerId: String, layerKey: String, text: String): List<FeatureEntity>
  /** Whether a layer holds any row (reads no JSON). */
  @Query(
    "SELECT EXISTS(SELECT 1 FROM feature WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey)",
  )
  suspend fun hasRows(collectionId: String, dataLayerId: String, layerKey: String): Boolean

  /** The next [limit] rows of a layer after [after], in id order, for reading a big layer a page at a time. */
  @Query(
    "SELECT * FROM feature WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey " +
      "AND globalId > :after ORDER BY globalId LIMIT :limit",
  )
  suspend fun page(collectionId: String, dataLayerId: String, layerKey: String, after: String, limit: Int): List<FeatureEntity>

  /**
   * The rows whose JSON is longer than [minChars], by key only (the rows themselves can be too big to read back). Android reads
   * a row through a window of about 2 MB, so a record from before big inline pictures were replaced on the way in may not be readable.
   */
  @Query("SELECT collectionId, dataLayerId, layerKey, globalId FROM feature WHERE length(featureJson) > :minChars")
  suspend fun keysLongerThan(minChars: Int): List<FeatureKey>
  @Query(
    "SELECT length(featureJson) FROM feature WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId " +
      "AND layerKey = :layerKey AND globalId = :globalId",
  )
  suspend fun jsonLength(collectionId: String, dataLayerId: String, layerKey: String, globalId: String): Int?
  /** [count] characters of the row's JSON from [from] (counted from 1), so a row over the window is read in pieces. */
  @Query(
    "SELECT substr(featureJson, :from, :count) FROM feature WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId " +
      "AND layerKey = :layerKey AND globalId = :globalId",
  )
  suspend fun jsonSlice(collectionId: String, dataLayerId: String, layerKey: String, globalId: String, from: Int, count: Int): String?
  @Query("SELECT cachedAt FROM feature WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey AND globalId = :globalId")
  suspend fun cachedAtOf(collectionId: String, dataLayerId: String, layerKey: String, globalId: String): String?
  /** Writes [json] only if the row is still the one that was read (same time cached and same length), so a newer copy is never overwritten. */
  @Query(
    "UPDATE feature SET featureJson = :json WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId " +
      "AND layerKey = :layerKey AND globalId = :globalId AND cachedAt = :expectedCachedAt AND length(featureJson) = :expectedLength",
  )
  suspend fun replaceJson(collectionId: String, dataLayerId: String, layerKey: String, globalId: String, json: String, expectedCachedAt: String, expectedLength: Int): Int
  @Query("SELECT COUNT(*) FROM feature WHERE collectionId = :collectionId") suspend fun countForCollection(collectionId: String): Int
  @Query("SELECT * FROM feature WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey AND globalId = :globalId")
  suspend fun get(collectionId: String, dataLayerId: String, layerKey: String, globalId: String): FeatureEntity?
  @Query("DELETE FROM feature WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey")
  suspend fun deleteForLayer(collectionId: String, dataLayerId: String, layerKey: String)
  /** After a full pull: drop the layer's rows that the pull did not
   *  write (it stamps every row it writes with `keepCachedAt`). A row
   *  cached after the pull began (a feature this phone sent meanwhile)
   *  is newer than the pull's view and stays. */
  @Query(
    "DELETE FROM feature WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId " +
      "AND layerKey = :layerKey AND cachedAt != :keepCachedAt AND julianday(cachedAt) < julianday(:pullStartedAt)",
  )
  suspend fun deleteStaleForLayer(collectionId: String, dataLayerId: String, layerKey: String, keepCachedAt: String, pullStartedAt: String)
  /** One statement; callers go through [deleteByGlobalIds], which keeps
   *  the id list under SQLite's bind variable limit. */
  @Query(
    "DELETE FROM feature WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId " +
      "AND layerKey = :layerKey AND globalId IN (:globalIds)",
  )
  suspend fun deleteByGlobalIdsChunk(
    collectionId: String,
    dataLayerId: String,
    layerKey: String,
    globalIds: List<String>,
  )
  @Query("DELETE FROM feature WHERE collectionId = :collectionId") suspend fun deleteForCollection(collectionId: String)
  /** Cached copies stamped before [cutoff] (an ISO instant), except any a queue row still refers to. */
  @Query(
    "DELETE FROM feature WHERE collectionId = :collectionId AND julianday(cachedAt) < julianday(:cutoff) " +
      "AND globalId NOT IN (SELECT globalId FROM queue WHERE collectionId = :collectionId)",
  )
  suspend fun deleteCachedBefore(collectionId: String, cutoff: String): Int
  /** The layers that have cached rows, for pruning layers the map no
   *  longer has. */
  @Query("SELECT DISTINCT dataLayerId, layerKey FROM feature WHERE collectionId = :collectionId")
  suspend fun cachedLayers(collectionId: String): List<CachedLayerRef>

  /** Swap one cached feature's JSON only if it is still `expected`. */
  @Query(
    "UPDATE feature SET featureJson = :next WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId " +
      "AND layerKey = :layerKey AND globalId = :globalId AND featureJson = :expected",
  )
  suspend fun replaceJsonIf(
    collectionId: String,
    dataLayerId: String,
    layerKey: String,
    globalId: String,
    expected: String,
    next: String,
  ): Int
}

/** One (dataLayerId, layerKey) pair with cached features. */
data class CachedLayerRef(val dataLayerId: String, val layerKey: String)

/** Ids per DELETE. Room binds one variable per id, and the platform
 *  SQLite on Android 9 to 11 (minSdk is 28) allows at most 999. */
const val DELETE_IDS_PER_STATEMENT = 500

/**
 * Delete features by global id in chunks. A delta page can carry up to
 * 10,000 deletes; as one statement that threw on older devices and
 * sent the downloader to a full re-pull every time.
 */
suspend fun FeatureDao.deleteByGlobalIds(
  collectionId: String,
  dataLayerId: String,
  layerKey: String,
  globalIds: List<String>,
) {
  for (chunk in globalIds.chunked(DELETE_IDS_PER_STATEMENT)) {
    deleteByGlobalIdsChunk(collectionId, dataLayerId, layerKey, chunk)
  }
}

@Dao
interface FormDao {
  @Upsert suspend fun upsert(row: FormEntity)
  @Query("SELECT * FROM form WHERE id = :id") suspend fun get(id: String): FormEntity?
  @Query("DELETE FROM form WHERE id = :id") suspend fun delete(id: String)
  /** The kept edits (by id only) whose text is longer than [minChars]: such a row may be too big to read back whole. */
  @Query("SELECT id FROM form WHERE substr(id, 1, 10) = 'editdraft/' AND length(schemaJson) > :minChars")
  suspend fun keptEditIdsLongerThan(minChars: Int): List<String>
  @Query("SELECT length(schemaJson) FROM form WHERE id = :id") suspend fun jsonLength(id: String): Int?
  @Query("SELECT cachedAt FROM form WHERE id = :id") suspend fun cachedAtOf(id: String): String?
  /** Emits when the row is written, so a screen can read again what it holds (null while there is no row). */
  @Query("SELECT cachedAt FROM form WHERE id = :id") fun observeCachedAt(id: String): kotlinx.coroutines.flow.Flow<String?>
  @Query("SELECT substr(schemaJson, :from, :count) FROM form WHERE id = :id") suspend fun jsonSlice(id: String, from: Int, count: Int): String?
  @Query("UPDATE form SET schemaJson = :json WHERE id = :id AND cachedAt = :expectedCachedAt AND length(schemaJson) = :expectedLength")
  suspend fun replaceJson(id: String, json: String, expectedCachedAt: String, expectedLength: Int): Int
  /** Every kept edit's text (not the cached form definitions), for the leftover-files count, which only searches them for file ids. */
  @Query("SELECT schemaJson FROM form WHERE substr(id, 1, 10) = 'editdraft/'") suspend fun keptEditTexts(): List<String>
  @Query("DELETE FROM form WHERE substr(id, 1, length(:prefix)) = :prefix") suspend fun deleteWithPrefix(prefix: String)
  /** Rows whose id starts with [prefix] (a plain prefix test, so `_` and `%` in it mean themselves). */
  @Query("SELECT * FROM form WHERE substr(id, 1, length(:prefix)) = :prefix") suspend fun withPrefix(prefix: String): List<FormEntity>
  /** How many rows start with [prefix], kept up to date. */
  @Query("SELECT COUNT(*) FROM form WHERE substr(id, 1, length(:prefix)) = :prefix") fun observeCountWithPrefix(prefix: String): kotlinx.coroutines.flow.Flow<Int>
  @Query("SELECT COUNT(*) FROM form WHERE substr(id, 1, length(:prefix)) = :prefix") suspend fun countWithPrefix(prefix: String): Int
}

@Dao
interface OfflinePackageDao {
  @Upsert suspend fun upsert(row: OfflinePackageEntity)
  @Query("SELECT * FROM offline_package WHERE collectionId = :collectionId") suspend fun forCollection(collectionId: String): List<OfflinePackageEntity>
  @Query("DELETE FROM offline_package WHERE collectionId = :collectionId AND areaId = :areaId") suspend fun delete(collectionId: String, areaId: String)
  @Query("SELECT * FROM offline_package") suspend fun all(): List<OfflinePackageEntity>
  /** Every row that names this file; more than one means collections share it. */
  @Query("SELECT * FROM offline_package WHERE filePath = :filePath") suspend fun byPath(filePath: String): List<OfflinePackageEntity>
}

@Dao
interface DraftDao {
  @Upsert suspend fun upsert(row: DraftEntity)
  @Query("SELECT * FROM draft WHERE id = :id") suspend fun get(id: String): DraftEntity?
  @Query("SELECT * FROM draft WHERE collectionId = :collectionId ORDER BY updatedAt DESC")
  suspend fun forCollection(collectionId: String): List<DraftEntity>
  @Query("SELECT * FROM draft") suspend fun all(): List<DraftEntity>
  /** Every draft's answers, for the leftover-files count, which only searches them for file ids. */
  @Query("SELECT responseJson FROM draft") suspend fun allTexts(): List<String>
  @Query("SELECT * FROM draft") fun observeAll(): kotlinx.coroutines.flow.Flow<List<DraftEntity>>
  @Query("DELETE FROM draft WHERE id = :id") suspend fun delete(id: String)
}

@Dao
interface QueueDao {
  @Upsert suspend fun upsert(row: QueueEntity)
  @Query("SELECT * FROM queue WHERE collectionId = :collectionId AND id = :id") suspend fun get(collectionId: String, id: String): QueueEntity?
  @Query("SELECT * FROM queue WHERE collectionId = :collectionId ORDER BY queuedAt") suspend fun forCollection(collectionId: String): List<QueueEntity>
  @Query("SELECT * FROM queue WHERE collectionId = :collectionId ORDER BY queuedAt") fun observeForCollection(collectionId: String): Flow<List<QueueEntity>>
  @Query("SELECT * FROM queue WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey AND globalId = :globalId ORDER BY queuedAt")
  suspend fun forFeature(collectionId: String, dataLayerId: String, layerKey: String, globalId: String): List<QueueEntity>
  @Query("SELECT * FROM queue WHERE collectionId = :collectionId AND syncStatus = :status ORDER BY queuedAt")
  suspend fun byStatus(collectionId: String, status: String): List<QueueEntity>
  @Query("DELETE FROM queue WHERE collectionId = :collectionId AND id = :id") suspend fun delete(collectionId: String, id: String)

  /** Every queued row, oldest first, for the Outbox screen and its badge. */
  @Query("SELECT * FROM queue ORDER BY queuedAt") fun observeAll(): Flow<List<QueueEntity>>
  /** Every queued row's properties, for the leftover-files count, which only searches them for file ids. */
  @Query("SELECT COALESCE(propertiesJson, '') FROM queue") suspend fun allTexts(): List<String>

  /** Rows a drain can still send (pending or failed). Emits on every
   *  change to the table, so the app reschedules the background drain. */
  @Query("SELECT COUNT(*) FROM queue WHERE syncStatus IN ('pending', 'failed')")
  fun observeSendableCount(): Flow<Int>

  /** Rows a drain can still send (pending or failed), for every account on the phone. */
  @Query("SELECT * FROM queue WHERE syncStatus IN ('pending', 'failed')") suspend fun sendable(): List<QueueEntity>

  /** The collections that have at least one queued row. */
  @Query("SELECT DISTINCT collectionId FROM queue") suspend fun queuedCollectionIds(): List<String>

  /**
   * Put a failed or refused row back in line: pending, with its
   * refusal and attempt history cleared. Conditional, so a row a drain
   * claimed in the meantime is left alone. Returns the rows changed.
   */
  @Query(
    "UPDATE queue SET syncStatus = 'pending', failureJson = NULL, conflictCurrentJson = NULL, " +
      "retryCount = NULL, lastAttemptAt = NULL " +
      "WHERE collectionId = :collectionId AND id = :id AND syncStatus IN ('failed', 'rejected')",
  )
  suspend fun requeue(collectionId: String, id: String): Int

  /**
   * A whole pass for a collection failed before or between rows: put the reason on this account's
   * waiting rows. A row that already failed keeps its own, more specific reason.
   */
  @Query(
    "UPDATE queue SET failureJson = :reason " +
      "WHERE collectionId = :collectionId AND ownerUserId = :userId AND portal = :portal AND syncStatus = 'pending'",
  )
  suspend fun noteDrainFailure(collectionId: String, userId: String, portal: String, reason: String): Int

  /** Delete a row unless a drain is sending it right now. */
  @Query("DELETE FROM queue WHERE collectionId = :collectionId AND id = :id AND syncStatus != 'syncing'")
  suspend fun deleteUnlessSending(collectionId: String, id: String): Int

  /**
   * Claim a row for a drain: flip it to 'syncing' and stamp the
   * attempt, but only if it is still in the state the caller saw.
   * Returns the rows changed, so 0 means another drain took it. The
   * conditional UPDATE is what makes the claim atomic; the web store
   * does the same inside one IndexedDB transaction.
   */
  @Query(
    // From the claim on, the request may reach the server, so the row
    // is marked and stays marked on every write-back.
    "UPDATE queue SET syncStatus = 'syncing', lastAttemptAt = :attemptAt, mayHaveReachedServer = 1 " +
      "WHERE collectionId = :collectionId AND id = :id AND syncStatus = :expectedStatus " +
      // SQLite's IS treats two NULLs as equal, so one clause covers a
      // never-attempted row and an attempted one.
      "AND lastAttemptAt IS :expectedAttemptAt",
  )
  suspend fun claim(collectionId: String, id: String, expectedStatus: String, expectedAttemptAt: String?, attemptAt: String): Int

  /**
   * Move a queued row's conflict guard to a new head after an earlier
   * edit of the same feature landed. Touches only the base, and only
   * while the row is still pending / failed with the base the caller
   * read, so it never overwrites a fold or a claim that happened since.
   */
  @Query(
    "UPDATE queue SET baseObservationId = :head " +
      "WHERE collectionId = :collectionId AND id = :id AND syncStatus IN ('pending', 'failed') " +
      "AND baseObservationId IS :expectedBase",
  )
  suspend fun rebase(collectionId: String, id: String, expectedBase: String?, head: String): Int

  @Transaction
  suspend fun replaceChain(collectionId: String, removeIds: List<String>, keep: QueueEntity?) {
    for (id in removeIds) delete(collectionId, id)
    if (keep != null) upsert(keep)
  }

  /**
   * [replaceChain], but only when every row of the chain is still
   * exactly as the caller read it (status and last attempt). A fold is
   * read, worked out and then written; if a drain claimed one of those
   * rows in between, writing the fold would reset a row that is being
   * sent, and the drain's delete on success would then drop the newer
   * edit. Returns false, changing nothing, when any row moved on.
   */
  @Transaction
  suspend fun replaceChainIfUnchanged(
    collectionId: String,
    readRows: List<QueueEntity>,
    removeIds: List<String>,
    keep: QueueEntity?,
  ): Boolean {
    for (read in readRows) {
      val now = get(collectionId, read.id) ?: return false
      if (now.syncStatus != read.syncStatus || now.lastAttemptAt != read.lastAttemptAt) return false
    }
    replaceChain(collectionId, removeIds, keep)
    return true
  }
}

@Dao
interface BlobDao {
  @Upsert suspend fun upsert(row: BlobEntity)
  @Query("SELECT * FROM blob WHERE id = :id") suspend fun get(id: String): BlobEntity?
  @Query("SELECT * FROM blob WHERE id IN (:ids)") suspend fun getAll(ids: List<String>): List<BlobEntity>
  @Query("SELECT * FROM blob WHERE id IN (:ids)") fun observeAll(ids: List<String>): Flow<List<BlobEntity>>
  @Query("SELECT * FROM blob ORDER BY capturedAt") suspend fun all(): List<BlobEntity>
  @Query("SELECT * FROM blob") fun observeEvery(): Flow<List<BlobEntity>>
  @Query("SELECT * FROM blob WHERE collectionId = :collectionId ORDER BY capturedAt")
  suspend fun forCollection(collectionId: String): List<BlobEntity>
  @Query("SELECT * FROM blob WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey AND globalId = :globalId ORDER BY capturedAt")
  suspend fun forFeature(collectionId: String, dataLayerId: String, layerKey: String, globalId: String): List<BlobEntity>
  @Query("SELECT * FROM blob WHERE ownerUserId IS :userId AND portal IS :portal ORDER BY capturedAt")
  suspend fun forAccount(userId: String?, portal: String?): List<BlobEntity>
  @Query("DELETE FROM blob WHERE id = :id") suspend fun delete(id: String)

  /** Delete a file's row unless a drain is sending it right now. 0 rows changed means it was being sent (or is gone). */
  @Query("DELETE FROM blob WHERE id = :id AND state != 'uploading'") suspend fun deleteUnlessSending(id: String): Int

  /**
   * Files a drain can still upload: layer attachments, and the photos a form
   * captured once their record is on the server (the record goes first and
   * its photos follow). Held files wait for their form. Emits on every
   * change, so the app reschedules the background drain.
   */
  @Query("SELECT COUNT(*) FROM blob WHERE state IN ('pending', 'failed', 'insert-sent')")
  fun observeSendableCount(): Flow<Int>

  @Query("SELECT DISTINCT collectionId FROM blob WHERE state IN ('pending', 'failed', 'insert-sent')")
  suspend fun sendableCollectionIds(): List<String>

  /**
   * Claim a file for an upload attempt, only if it is still as the
   * caller saw it. 0 rows changed means another drain took it.
   */
  @Query(
    "UPDATE blob SET state = 'uploading', lastAttemptAt = :attemptAt " +
      "WHERE id = :id AND state = :expectedState AND lastAttemptAt IS :expectedAttemptAt",
  )
  suspend fun claim(id: String, expectedState: String, expectedAttemptAt: String?, attemptAt: String): Int

  /**
   * Held files captured before [before] (an ISO instant) whose record has no draft: left behind by an edit the
   * system killed before it was saved or left. A draft's own files are never listed.
   */
  @Query(
    "SELECT * FROM blob WHERE state = 'held' AND julianday(capturedAt) < julianday(:before) " +
      "AND globalId NOT IN (SELECT id FROM draft)",
  )
  suspend fun staleHeld(before: String): List<BlobEntity>

  /** Let a feature's held photos be sent. Returns how many were released. */
  @Query(
    "UPDATE blob SET state = 'pending' WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId " +
      "AND layerKey = :layerKey AND globalId = :globalId AND state = 'held' " +
      "AND ownerUserId IS :userId AND portal IS :portal",
  )
  suspend fun release(collectionId: String, dataLayerId: String, layerKey: String, globalId: String, userId: String?, portal: String?): Int

  /** Let one held photo be sent. */
  @Query("UPDATE blob SET state = 'pending' WHERE id = :id AND state = 'held'")
  suspend fun releaseOne(id: String): Int

  /** The bytes are in object storage; a retry goes straight to registering them. */
  @Query("UPDATE blob SET storageKey = :key, storageUrl = :url, storedAt = :storedAt WHERE id = :id")
  suspend fun setStorage(id: String, key: String, url: String, storedAt: String)

  /** Write back the result of an attempt. */
  @Query("UPDATE blob SET state = :state, retryCount = :retryCount, failureJson = :failureJson WHERE id = :id")
  suspend fun settle(id: String, state: String, retryCount: Int, failureJson: String?)
}

@Dao
interface TrackDao {
  @Insert suspend fun insertTrack(row: TrackEntity)
  @Insert suspend fun insertPoint(row: TrackPointEntity)
  @Query("UPDATE track SET pointCount = :pointCount, distanceM = :distanceM WHERE id = :id")
  suspend fun updateProgress(id: String, pointCount: Int, distanceM: Double)
  @Query("UPDATE track SET endedAt = :endedAt, pointCount = :pointCount, distanceM = :distanceM WHERE id = :id")
  suspend fun finish(id: String, endedAt: String, pointCount: Int, distanceM: Double)
  @Query("SELECT * FROM track WHERE id = :id") suspend fun get(id: String): TrackEntity?
  /** One person's tracks on one portal. A track with no recorded owner belongs to nobody here, so it is listed for no one. */
  @Query("SELECT * FROM track WHERE ownerUserId = :userId AND portal = :portal ORDER BY startedAt DESC")
  fun observeFor(userId: String, portal: String): Flow<List<TrackEntity>>

  /** How many tracks have no recorded owner (made before tracks were stamped). They are kept, and listed for no one. */
  @Query("SELECT COUNT(*) FROM track WHERE ownerUserId IS NULL OR portal IS NULL") suspend fun countUnowned(): Int

  /** Delete one person's tracks on one portal (their points go with them). Used only when an organization clears a removed account. */
  @Query("DELETE FROM track WHERE ownerUserId = :userId AND portal = :portal") suspend fun deleteFor(userId: String, portal: String): Int
  @Query("SELECT * FROM track WHERE endedAt IS NULL ORDER BY startedAt DESC LIMIT 1") suspend fun unfinished(): TrackEntity?
  @Query("SELECT * FROM track_point WHERE trackId = :trackId ORDER BY fixAtMs, id")
  suspend fun points(trackId: String): List<TrackPointEntity>
  @Query("DELETE FROM track WHERE id = :id") suspend fun delete(id: String)
}

/** Bytes for one collection, as a storage query reports them. */
data class CollectionBytes(val collectionId: String, val bytes: Long)

/** [CollectionBytes] split by who queued or captured it, for the sums that are one account's own. */
data class OwnedBytes(val collectionId: String, val ownerUserId: String?, val portal: String?, val bytes: Long)

/**
 * What the device holds, per collection, for the account and storage
 * screen. Sizes of text columns are bytes (cast to a blob first, since
 * SQLite's LENGTH counts characters on text), so they are close to what
 * the database file holds without being exact: the file also carries
 * indexes and free pages.
 */
@Dao
interface StorageDao {
  /** Prepared basemap packages on disk. */
  @Query("SELECT collectionId AS collectionId, SUM(sizeBytes) AS bytes FROM offline_package GROUP BY collectionId")
  suspend fun packageBytes(): List<CollectionBytes>

  /** Cached features. */
  @Query("SELECT collectionId AS collectionId, SUM(LENGTH(CAST(featureJson AS BLOB))) AS bytes FROM feature GROUP BY collectionId")
  suspend fun featureBytes(): List<CollectionBytes>

  /** The collection item, its layer schemas and the forms bound to its layers. */
  @Query(
    "SELECT collectionId AS collectionId, SUM(bytes) AS bytes FROM (" +
      "SELECT id AS collectionId, LENGTH(CAST(dataJson AS BLOB)) AS bytes FROM collection " +
      "UNION ALL " +
      "SELECT collectionId AS collectionId, LENGTH(CAST(fieldsJson AS BLOB)) AS bytes FROM layer " +
      "UNION ALL " +
      "SELECT l.collectionId AS collectionId, LENGTH(CAST(f.schemaJson AS BLOB)) AS bytes FROM form f " +
      "JOIN (SELECT DISTINCT collectionId, boundFormItemId FROM layer WHERE boundFormItemId IS NOT NULL) l " +
      "ON l.boundFormItemId = f.id" +
      ") GROUP BY collectionId",
  )
  suspend fun schemaBytes(): List<CollectionBytes>

  /** Edits not yet sent (the Outbox's rows), by the size of what they carry. */
  @Query(
    "SELECT collectionId AS collectionId, " +
      "SUM(LENGTH(CAST(COALESCE(propertiesJson, '') || COALESCE(geometryJson, '') AS BLOB))) AS bytes " +
      "FROM queue WHERE syncStatus != 'synced' GROUP BY collectionId",
  )
  suspend fun queuedBytes(): List<CollectionBytes>

  /** [queuedBytes], by owner. */
  @Query(
    "SELECT collectionId AS collectionId, ownerUserId AS ownerUserId, portal AS portal, " +
      "SUM(LENGTH(CAST(COALESCE(propertiesJson, '') || COALESCE(geometryJson, '') AS BLOB))) AS bytes " +
      "FROM queue WHERE syncStatus != 'synced' GROUP BY collectionId, ownerUserId, portal",
  )
  suspend fun queuedBytesByOwner(): List<OwnedBytes>

  /** Photos and files waiting to upload. */
  @Query("SELECT collectionId AS collectionId, SUM(sizeBytes) AS bytes FROM blob GROUP BY collectionId")
  suspend fun blobBytes(): List<CollectionBytes>

  /** [blobBytes], by owner. */
  @Query(
    "SELECT collectionId AS collectionId, ownerUserId AS ownerUserId, portal AS portal, SUM(sizeBytes) AS bytes " +
      "FROM blob GROUP BY collectionId, ownerUserId, portal",
  )
  suspend fun blobBytesByOwner(): List<OwnedBytes>
}

@Dao
interface SubmissionDao {
  @Upsert suspend fun upsert(row: SubmissionEntity)
  @Query("SELECT * FROM submission WHERE id = :id") suspend fun get(id: String): SubmissionEntity?
  @Query("DELETE FROM submission WHERE id = :id") suspend fun delete(id: String)

  /** What was saved in [collectionId] at or after [since] (ISO 8601, UTC), newest first. */
  @Query("SELECT * FROM submission WHERE collectionId = :collectionId AND at >= :since ORDER BY at DESC")
  fun observeSince(collectionId: String, since: String): Flow<List<SubmissionEntity>>

  @Query("DELETE FROM submission WHERE at < :before") suspend fun deleteBefore(before: String): Int
}

@Dao
interface AttachmentDeleteDao {
  @Upsert suspend fun upsert(row: AttachmentDeleteEntity)
  @Query("SELECT * FROM attachment_delete WHERE id = :id") suspend fun get(id: String): AttachmentDeleteEntity?
  @Query("DELETE FROM attachment_delete WHERE id = :id") suspend fun delete(id: String)
  @Query("SELECT * FROM attachment_delete WHERE collectionId = :collectionId ORDER BY queuedAt")
  suspend fun forCollection(collectionId: String): List<AttachmentDeleteEntity>
  @Query("SELECT * FROM attachment_delete WHERE collectionId = :collectionId AND dataLayerId = :dataLayerId AND layerKey = :layerKey AND globalId = :globalId")
  suspend fun forFeature(collectionId: String, dataLayerId: String, layerKey: String, globalId: String): List<AttachmentDeleteEntity>
  @Query("SELECT * FROM attachment_delete WHERE ownerUserId IS :userId AND portal IS :portal")
  suspend fun forAccount(userId: String?, portal: String?): List<AttachmentDeleteEntity>

  /** Deletes a drain can still send. Emits on every change, so the app reschedules the background drain. */
  @Query("SELECT COUNT(*) FROM attachment_delete WHERE state IN ('pending', 'failed')")
  fun observeSendableCount(): Flow<Int>

  @Query("SELECT DISTINCT collectionId FROM attachment_delete WHERE state IN ('pending', 'failed')")
  suspend fun sendableCollectionIds(): List<String>

  /** Claim a delete for an attempt, only if it is still as the caller saw it. 0 rows changed means another drain took it. */
  @Query(
    "UPDATE attachment_delete SET state = 'uploading', lastAttemptAt = :attemptAt " +
      "WHERE id = :id AND state = :expectedState AND lastAttemptAt IS :expectedAttemptAt",
  )
  suspend fun claim(id: String, expectedState: String, expectedAttemptAt: String?, attemptAt: String): Int

  /** Write back the result of an attempt. */
  @Query("UPDATE attachment_delete SET state = :state, retryCount = :retryCount, failureJson = :failureJson WHERE id = :id")
  suspend fun settle(id: String, state: String, retryCount: Int, failureJson: String?)
}
