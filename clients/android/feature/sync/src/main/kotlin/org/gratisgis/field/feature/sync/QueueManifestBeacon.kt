// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import android.content.Context
import android.os.Build
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.CollectionEntity
import org.gratisgis.field.core.database.QueueEntity
import java.io.File
import java.util.UUID

/**
 * The body of `POST /api/field/queue-manifest`, as the web app's
 * `offline-queue-beacon.ts` builds it: per downloaded collection, what
 * is waiting in the queue, as metadata only. The record payloads (the
 * attribute values and the geometry) never go in it; they stay on the
 * device until the drain sends them.
 *
 * Same privacy rule as the web: the manifest is the signed-in
 * account's. It lists the rows that account owns (and legacy rows with
 * no owner) on this portal, and nothing another account left on the
 * same device, because the server files the beacon under the caller.
 */
object QueueManifest {
  /** Per collection, so the body stays small on a stuck queue. The server has its own cap. */
  const val MAX_RECORDS_PER_COLLECTION = 200

  fun build(
    deviceFingerprint: String,
    scope: AccountScope,
    collections: List<CollectionEntity>,
    queue: List<QueueEntity>,
    storageUsage: Long?,
    userAgent: String?,
  ): JsonObject = buildJsonObject {
    put("deviceFingerprint", deviceFingerprint)
    put(
      "manifest",
      buildJsonArray {
        for (c in collections.filter { scope.ownsCollection(it) }.sortedBy { it.id }) {
          val rows = queue
            .filter { it.collectionId == c.id && scope.ownsQueueRow(it) && it.syncStatus != "synced" }
            .sortedBy { it.queuedAt }
            .take(MAX_RECORDS_PER_COLLECTION)
          add(
            buildJsonObject {
              put("dataCollectionId", c.id)
              put("cachedAt", c.downloadedAt?.let { JsonPrimitive(it) } ?: JsonNull)
              put("queuedRecords", JsonArray(rows.map(::record)))
            },
          )
        }
      },
    )
    if (storageUsage != null) put("storageUsage", storageUsage)
    if (!userAgent.isNullOrBlank()) put("userAgent", userAgent.take(512))
  }

  private fun record(row: QueueEntity): JsonObject = buildJsonObject {
    put("id", row.id)
    put("op", row.op)
    put("layerId", row.dataLayerId)
    put("queuedAt", row.queuedAt)
    // A row mid-flight is still owed to the server, so it reads as pending;
    // a refusal is its own state, so the admin can tell "offline" from
    // "the server said no and a person has to look".
    put("status", if (row.syncStatus == "failed" || row.syncStatus == "rejected") row.syncStatus else "pending")
    row.failureJson?.let { text ->
      // The reason as a code, not a sentence: the admin reading it may not share the worker's language.
      (runCatching { Json.parseToJsonElement(text) }.getOrNull() as? JsonObject)?.let { put("lastError", it) }
    }
    row.retryCount?.let { put("attempts", it) }
  }
}

/**
 * Posts the queue manifest after a background drain, best effort: a
 * failed post is dropped, never retried and never fails the worker.
 * The next drain reports again.
 */
object QueueManifestBeacon {

  suspend fun post(ctx: DrainContext, context: Context): Boolean {
    return try {
      val app = context.applicationContext
      val body = withContext(Dispatchers.IO) {
        val collections = ctx.db.collections().all()
        val queue = collections.flatMap { ctx.db.queue().forCollection(it.id) }
        QueueManifest.build(
          deviceFingerprint = DeviceFingerprint.get(app),
          scope = ctx.scope,
          collections = collections,
          queue = queue,
          storageUsage = storageUsage(app),
          userAgent = userAgent(app),
        )
      }
      ctx.portal.postQueueManifest(body)
      true
    } catch (e: CancellationException) {
      throw e
    } catch (_: Throwable) {
      false
    }
  }

  private fun userAgent(context: Context): String {
    val version = runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull()
    return "GratisGIS Field/${version ?: "?"} (Android ${Build.VERSION.RELEASE}; ${Build.MODEL})"
  }

  /** Bytes the app holds: its files (packages, photos) and its database. */
  private fun storageUsage(context: Context): Long {
    fun size(f: File): Long = if (f.isDirectory) (f.listFiles()?.sumOf(::size) ?: 0L) else f.length()
    val db = context.databaseList().sumOf { name -> context.getDatabasePath(name).length() }
    return size(context.filesDir) + db
  }
}

/**
 * A random id for this install, so the admin can tell one person's two
 * devices apart. Not derived from anything about the device; it goes
 * with an uninstall.
 */
object DeviceFingerprint {
  private const val PREFS = "gratisgis.field.device"
  private const val KEY = "fingerprint"

  @Synchronized
  fun get(context: Context): String {
    val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    prefs.getString(KEY, null)?.takeIf { it.length >= 8 }?.let { return it }
    return UUID.randomUUID().toString().also { prefs.edit().putString(KEY, it).apply() }
  }
}
