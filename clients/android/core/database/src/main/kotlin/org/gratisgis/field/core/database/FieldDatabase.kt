// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.SQLiteConnection
import androidx.sqlite.execSQL

@Database(
  entities = [
    CollectionEntity::class,
    LayerEntity::class,
    FeatureEntity::class,
    FormEntity::class,
    OfflinePackageEntity::class,
    QueueEntity::class,
    DraftEntity::class,
    BlobEntity::class,
    TrackEntity::class,
    TrackPointEntity::class,
    SubmissionEntity::class,
    AttachmentDeleteEntity::class,
  ],
  version = 13,
  exportSchema = true,
)
abstract class FieldDatabase : RoomDatabase() {
  abstract fun collections(): CollectionDao
  abstract fun layers(): LayerDao
  abstract fun features(): FeatureDao
  abstract fun forms(): FormDao
  abstract fun offlinePackages(): OfflinePackageDao
  abstract fun queue(): QueueDao
  abstract fun drafts(): DraftDao
  abstract fun blobs(): BlobDao
  abstract fun tracks(): TrackDao
  abstract fun submissions(): SubmissionDao
  abstract fun storage(): StorageDao
  abstract fun attachmentDeletes(): AttachmentDeleteDao
  abstract fun addressMoves(): AddressMoveDao

  companion object {
    fun open(context: Context): FieldDatabase =
      Room.databaseBuilder(context.applicationContext, FieldDatabase::class.java, "gratisgis-field.db")
        .addMigrations(MIGRATION_1_2, MIGRATION_2_3, MIGRATION_3_4, MIGRATION_4_5, MIGRATION_5_6, MIGRATION_6_7, MIGRATION_7_8, MIGRATION_8_9, MIGRATION_9_10, MIGRATION_10_11, MIGRATION_11_12, MIGRATION_12_13)
        // Survive abrupt process death after a draft upsert / package write.
        .setJournalMode(RoomDatabase.JournalMode.WRITE_AHEAD_LOGGING)
        .build()

    /** v2: queue rows carry the optimistic-concurrency base and, on a
     *  409, the server's current version. Additive; old rows read as
     *  null and replay exactly as they did. */
    val MIGRATION_1_2 = object : Migration(1, 2) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL("ALTER TABLE queue ADD COLUMN baseObservationId TEXT")
        connection.execSQL("ALTER TABLE queue ADD COLUMN conflictCurrentJson TEXT")
      }
    }

    /** v3: form drafts for A1 offline save (not the sync queue). */
    val MIGRATION_2_3 = object : Migration(2, 3) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL(
          "CREATE TABLE IF NOT EXISTS `draft` (" +
            "`id` TEXT NOT NULL, " +
            "`collectionId` TEXT NOT NULL, " +
            "`formId` TEXT NOT NULL, " +
            "`layerKey` TEXT, " +
            "`dataLayerId` TEXT, " +
            "`responseJson` TEXT NOT NULL, " +
            "`updatedAt` TEXT NOT NULL, " +
            "PRIMARY KEY(`id`))",
        )
        connection.execSQL(
          "CREATE INDEX IF NOT EXISTS `index_draft_collectionId` ON `draft` (`collectionId`)",
        )
        connection.execSQL(
          "CREATE INDEX IF NOT EXISTS `index_draft_collectionId_formId` ON `draft` (`collectionId`, `formId`)",
        )
      }
    }

    /** v4: per-layer syncVersion cursor for `delta?since=N` refresh
     *  (R4-android-field-delta / portal-web #350). Null on existing
     *  rows → next download still takes the full GeoJSON path once. */
    val MIGRATION_3_4 = object : Migration(3, 4) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL("ALTER TABLE layer ADD COLUMN syncVersion INTEGER")
      }
    }

    /**
     * v5: who owns each cached collection, draft and queued edit, and on
     * which portal, so a shared device shows each account only its own
     * work. Old rows get nulls; see [AccountScope] for how those read.
     * Layers record the box their features were limited to (null is
     * the whole layer, which is what every existing cache holds).
     * Queued edits get the "may have reached the server" flag. A row a
     * drain already tried may have landed, so it starts out set.
     */
    val MIGRATION_4_5 = object : Migration(4, 5) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL("ALTER TABLE collection ADD COLUMN ownerUserId TEXT")
        connection.execSQL("ALTER TABLE collection ADD COLUMN portal TEXT")
        connection.execSQL("ALTER TABLE layer ADD COLUMN syncBboxJson TEXT")
        connection.execSQL("ALTER TABLE queue ADD COLUMN portal TEXT")
        connection.execSQL("ALTER TABLE queue ADD COLUMN mayHaveReachedServer INTEGER NOT NULL DEFAULT 0")
        connection.execSQL("UPDATE queue SET mayHaveReachedServer = 1 WHERE lastAttemptAt IS NOT NULL")
        connection.execSQL("ALTER TABLE draft ADD COLUMN ownerUserId TEXT")
        connection.execSQL("ALTER TABLE draft ADD COLUMN portal TEXT")
      }
    }

    /**
     * v6: files captured in the field and waiting to be uploaded (A1).
     * A new table, so nothing existing changes.
     */
    val MIGRATION_5_6 = object : Migration(5, 6) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL(
          "CREATE TABLE IF NOT EXISTS `blob` (" +
            "`id` TEXT NOT NULL, " +
            "`collectionId` TEXT NOT NULL, " +
            "`dataLayerId` TEXT NOT NULL, " +
            "`layerKey` TEXT NOT NULL, " +
            "`globalId` TEXT NOT NULL, " +
            "`fieldKey` TEXT, " +
            "`fileName` TEXT NOT NULL, " +
            "`mimeType` TEXT NOT NULL, " +
            "`sizeBytes` INTEGER NOT NULL, " +
            "`filePath` TEXT NOT NULL, " +
            "`capturedAt` TEXT NOT NULL, " +
            "`ownerUserId` TEXT, " +
            "`portal` TEXT, " +
            "`state` TEXT NOT NULL, " +
            "`retryCount` INTEGER NOT NULL, " +
            "`lastAttemptAt` TEXT, " +
            "`storageKey` TEXT, " +
            "`storageUrl` TEXT, " +
            "`failureJson` TEXT, " +
            "`storedAt` TEXT, " +
            "PRIMARY KEY(`id`))",
        )
        connection.execSQL("CREATE INDEX IF NOT EXISTS `index_blob_collectionId` ON `blob` (`collectionId`)")
        connection.execSQL(
          "CREATE INDEX IF NOT EXISTS `index_blob_collectionId_dataLayerId_layerKey_globalId` " +
            "ON `blob` (`collectionId`, `dataLayerId`, `layerKey`, `globalId`)",
        )
      }
    }

    /**
     * v7: a draft keeps where its feature was placed (and the GPS fix it
     * was placed with), so a form opened from the map can be left and
     * resumed without moving the feature. Drafts from before this had
     * no place and could not be completed; no released build ever held
     * one (the app's first release is this version), so they are dropped
     * rather than left to fail at submit.
     */
    val MIGRATION_6_7 = object : Migration(6, 7) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL("DELETE FROM draft")
        // The photos held for those drafts have nothing to go with. (Their files
        // stay as small orphans; only a debug or dry-run install can have any.)
        connection.execSQL("DELETE FROM blob WHERE state = 'held'")
        connection.execSQL("ALTER TABLE draft ADD COLUMN geometryJson TEXT")
        connection.execSQL("ALTER TABLE draft ADD COLUMN gpsFixJson TEXT")
      }
    }

    /** v13: what the Outbox calls a queued change, worked out when it is queued. Additive; old rows read as null. */
    val MIGRATION_12_13 = object : Migration(12, 13) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL("ALTER TABLE queue ADD COLUMN label TEXT")
      }
    }

    /** v12: the clip fingerprint of a table under an area-limited share. Additive; old rows read as null. */
    val MIGRATION_11_12 = object : Migration(11, 12) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL("ALTER TABLE layer ADD COLUMN syncClipFingerprint TEXT")
      }
    }

    /**
     * v8: recorded tracks (G1). Two new tables, so nothing existing
     * changes. Deleting a track deletes its points.
     */
    /** v11: layer attachments the person deleted, waiting to be sent. A new table, so nothing existing changes. */
    val MIGRATION_10_11 = object : Migration(10, 11) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL(
          "CREATE TABLE IF NOT EXISTS `attachment_delete` (" +
            "`id` TEXT NOT NULL, " +
            "`collectionId` TEXT NOT NULL, " +
            "`dataLayerId` TEXT NOT NULL, " +
            "`layerKey` TEXT NOT NULL, " +
            "`globalId` TEXT NOT NULL, " +
            "`fileName` TEXT NOT NULL, " +
            "`mimeType` TEXT NOT NULL, " +
            "`queuedAt` TEXT NOT NULL, " +
            "`ownerUserId` TEXT, " +
            "`portal` TEXT, " +
            "`state` TEXT NOT NULL, " +
            "`retryCount` INTEGER NOT NULL, " +
            "`lastAttemptAt` TEXT, " +
            "`failureJson` TEXT, " +
            "PRIMARY KEY(`id`))",
        )
        connection.execSQL("CREATE INDEX IF NOT EXISTS `index_attachment_delete_collectionId` ON `attachment_delete` (`collectionId`)")
      }
    }

    /** v10: what this phone saved, kept after it is sent (the map's "recent" list). */
    val MIGRATION_9_10 = object : Migration(9, 10) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL(
          "CREATE TABLE IF NOT EXISTS `submission` (" +
            "`id` TEXT NOT NULL, " +
            "`collectionId` TEXT NOT NULL, " +
            "`dataLayerId` TEXT NOT NULL, " +
            "`layerKey` TEXT NOT NULL, " +
            "`globalId` TEXT NOT NULL, " +
            "`op` TEXT NOT NULL, " +
            "`at` TEXT NOT NULL, " +
            "`lat` REAL, " +
            "`lon` REAL, " +
            "`ownerUserId` TEXT, " +
            "`portal` TEXT, " +
            "PRIMARY KEY(`id`))",
        )
        connection.execSQL("CREATE INDEX IF NOT EXISTS `index_submission_collectionId_at` ON `submission` (`collectionId`, `at`)")
      }
    }

    /** v9: whether a layer accepts attachments (layer-level photos). */
    val MIGRATION_8_9 = object : Migration(8, 9) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL("ALTER TABLE layer ADD COLUMN attachmentsEnabled INTEGER NOT NULL DEFAULT 1")
      }
    }

    val MIGRATION_7_8 = object : Migration(7, 8) {
      override fun migrate(connection: SQLiteConnection) {
        connection.execSQL(
          "CREATE TABLE IF NOT EXISTS `track` (" +
            "`id` TEXT NOT NULL, " +
            "`name` TEXT NOT NULL, " +
            "`startedAt` TEXT NOT NULL, " +
            "`endedAt` TEXT, " +
            "`pointCount` INTEGER NOT NULL, " +
            "`distanceM` REAL NOT NULL, " +
            "`ownerUserId` TEXT, " +
            "`portal` TEXT, " +
            "PRIMARY KEY(`id`))",
        )
        connection.execSQL("CREATE INDEX IF NOT EXISTS `index_track_startedAt` ON `track` (`startedAt`)")
        connection.execSQL(
          "CREATE TABLE IF NOT EXISTS `track_point` (" +
            "`id` INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, " +
            "`trackId` TEXT NOT NULL, " +
            "`lat` REAL NOT NULL, " +
            "`lon` REAL NOT NULL, " +
            "`altitudeM` REAL, " +
            "`accuracyM` REAL, " +
            "`speedMps` REAL, " +
            "`fixAtMs` INTEGER NOT NULL, " +
            "`source` TEXT NOT NULL, " +
            "FOREIGN KEY(`trackId`) REFERENCES `track`(`id`) ON UPDATE NO ACTION ON DELETE CASCADE )",
        )
        connection.execSQL(
          "CREATE INDEX IF NOT EXISTS `index_track_point_trackId_fixAtMs` ON `track_point` (`trackId`, `fixAtMs`)",
        )
      }
    }
  }
}
