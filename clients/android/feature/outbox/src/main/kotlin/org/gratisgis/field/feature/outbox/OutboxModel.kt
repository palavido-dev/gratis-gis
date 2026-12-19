// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.outbox

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.feature.sync.RelatedRows

/** The four row states the Outbox shows, in the order it pins them. */
enum class OutboxStatus {
  /** Somebody else edited the same feature: a person has to look. */
  Conflict,

  /** Refused or failed. A refusal can never scroll out of sight. */
  Failed,

  /** A drain is sending it right now. */
  Sending,

  /** Queued, waiting for a connection or its turn. */
  Waiting,
}

/**
 * The reason a row is stuck, as the offline-message envelope the
 * drain stored (`{ code, params }`). The screen turns the code into a
 * sentence; a code this build has never heard of keeps its name so the
 * reason is never blank.
 */
data class OutboxReason(val code: String, val params: Map<String, String> = emptyMap()) {
  /** The server's own sentence, when the envelope carries one. */
  val serverMessage: String? get() = params["serverMessage"]?.takeIf { it.isNotBlank() }
}

/** What a bare HTTP status on a refused edit means, so the row can say it in plain words. */
enum class StatusKind {
  /** 401: the sign-in has expired. */
  SignIn,

  /** 403: this account may not do that here. */
  Forbidden,

  /** 413: the edit or photo is too big. */
  TooLarge,

  /** 5xx: the portal had a problem and the app will try again. */
  Server,

  /** Anything else keeps the server's own words. */
  Other,
  ;

  companion object {
    fun of(status: String?): StatusKind {
      val n = status?.toIntOrNull() ?: return Other
      return when {
        n == 401 -> SignIn
        n == 403 -> Forbidden
        n == 413 -> TooLarge
        n >= 500 -> Server
        else -> Other
      }
    }
  }
}

/** One queued edit, ready to draw. */
data class OutboxRow(
  val id: String,
  val collectionId: String,
  val status: OutboxStatus,
  /** insert, update or delete. */
  val op: String,
  val layerKey: String,
  /** First eight characters of the feature's global id. */
  val shortId: String,
  val queuedAt: String,
  val reason: OutboxReason?,
  val retryCount: Int,
  /** The queued edit's attribute values, `_`-prefixed system keys left out. */
  val queued: List<Pair<String, String>>,
  /** The server's version when it conflicted; null otherwise. */
  val server: ServerVersion?,
  val entity: QueueEntity,
  /** A related record whose parent has not been sent yet: the drain holds it until the parent is up. */
  val waitsForParent: Boolean = false,
  /** What the record is called from its own values ("Trash can"), when they name it: shown instead of its id. */
  val title: String? = null,
) {
  /** Retry puts a failed or refused row back in line. A conflict needs Re-apply, not a blind resend. */
  val canRetry: Boolean get() = status == OutboxStatus.Failed
  val canReapply: Boolean get() = status == OutboxStatus.Conflict
  /** As on the web: only a refused row (parked for a person) can be thrown away. Waiting and failed rows still retry on their own. */
  val canDiscard: Boolean get() = entity.syncStatus == "rejected"
}

/** What the server holds for a conflicted feature. */
sealed interface ServerVersion {
  /** The feature was deleted by someone else in between. */
  data object Deleted : ServerVersion

  data class Values(val values: List<Pair<String, String>>) : ServerVersion
}

/** One collection's unsent edits: all of them, and how many need the person (failed or in conflict). */
data class CollectionOutbox(val total: Int, val needsYou: Int)

/** Counts for the summary tiles and the tab badge. */
data class OutboxSummary(val waiting: Int, val sending: Int, val failed: Int, val conflict: Int) {
  /** Rows not yet sent: everything still in the queue. */
  val total: Int get() = waiting + sending + failed + conflict

  /** Refused or in conflict: a person has to look. */
  val needsYou: Int get() = failed + conflict

  /** Rows a "Sync now" could send. */
  val sendable: Int get() = waiting + failed
}

object OutboxModel {
  private val json = Json { ignoreUnknownKeys = true }
  private const val MAX_VALUES = 8
  private const val MAX_VALUE_LENGTH = 80

  /** The status a stored row shows as, or null for a row that is not queued any more (`synced`). */
  fun statusOf(row: QueueEntity): OutboxStatus? = when (row.syncStatus) {
    "pending" -> OutboxStatus.Waiting
    "syncing" -> OutboxStatus.Sending
    "failed" -> OutboxStatus.Failed
    "rejected" -> if (row.conflictCurrentJson != null) OutboxStatus.Conflict else OutboxStatus.Failed
    else -> null
  }

  fun toRow(entity: QueueEntity, waitsForParent: Boolean = false, title: String? = null): OutboxRow? {
    val status = statusOf(entity) ?: return null
    return OutboxRow(
      id = entity.id,
      collectionId = entity.collectionId,
      status = status,
      op = entity.op,
      layerKey = entity.layerKey,
      shortId = entity.globalId.take(8),
      queuedAt = entity.queuedAt,
      reason = parseReason(entity.failureJson),
      retryCount = entity.retryCount ?: 0,
      queued = describeProperties(entity.propertiesJson),
      server = if (status == OutboxStatus.Conflict) serverVersion(entity.conflictCurrentJson) else null,
      entity = entity,
      waitsForParent = waitsForParent,
      title = title,
    )
  }

  /**
   * What a queued change is called: the name worked out when it was queued, from the whole record ([QueueEntity.label]);
   * for a row from before that, from the record's own values in the layer's field order. An update queues only
   * the fields that changed (a Notes-only edit must not be named by the note), so an update or delete is named by the
   * record as the phone holds it ([storedFeatureJson], a GeoJSON Feature). An insert is named by what was queued.
   */
  fun titleOf(entity: QueueEntity, fieldsJson: String?, storedFeatureJson: String?): String? = entity.label ?: runCatching {
    val stored = (Json.parseToJsonElement(storedFeatureJson ?: "{}") as? JsonObject)?.get("properties") as? JsonObject
    // Only an insert is named by what was queued: an update or delete the phone holds no record for (a live-map edit)
    // would be named by the fields it changed, so it keeps the layer and id line.
    val props = if (entity.op == "insert") entity.propertiesJson?.let { Json.parseToJsonElement(it) } as? JsonObject else stored
    props?.let { RelatedRows.title(it, fieldsJson) }
  }.getOrNull()

  /** Rows in display order: refusals and conflicts first, then what is sending, then the waiting ones, oldest first within each. */
  fun rows(entities: List<QueueEntity>, waitingForParent: Set<String> = emptySet(), titles: Map<String, String> = emptyMap()): List<OutboxRow> =
    entities.mapNotNull { toRow(it, it.id in waitingForParent, titles[it.id]) }.sortedWith(compareBy<OutboxRow> { it.status.ordinal }.thenBy { it.queuedAt })

  /** Unsent edits per collection, for the badge on each collection's card. Collections with none are absent. */
  fun byCollection(rows: List<OutboxRow>): Map<String, CollectionOutbox> =
    rows.groupBy { it.collectionId }.mapValues { (_, r) ->
      CollectionOutbox(total = r.size, needsYou = r.count { it.status == OutboxStatus.Failed || it.status == OutboxStatus.Conflict })
    }

  fun summary(rows: List<OutboxRow>): OutboxSummary = OutboxSummary(
    waiting = rows.count { it.status == OutboxStatus.Waiting },
    sending = rows.count { it.status == OutboxStatus.Sending },
    failed = rows.count { it.status == OutboxStatus.Failed },
    conflict = rows.count { it.status == OutboxStatus.Conflict },
  )

  /**
   * Read a stored `failureJson`. An envelope keeps its code and
   * params; plain text (from a build before codes) becomes
   * `legacy.text`; nothing stays null.
   */
  fun parseReason(failureJson: String?): OutboxReason? {
    if (failureJson.isNullOrBlank()) return null
    val parsed = runCatching { json.parseToJsonElement(failureJson) }.getOrNull()
    val obj = parsed as? JsonObject
    val code = (obj?.get("code") as? JsonPrimitive)?.contentOrNull
    if (obj == null || code == null) {
      val text = (parsed as? JsonPrimitive)?.contentOrNull ?: failureJson
      return OutboxReason("legacy.text", mapOf("text" to text))
    }
    val params = (obj["params"] as? JsonObject)
      ?.mapNotNull { (k, v) -> (v as? JsonPrimitive)?.contentOrNull?.let { k to it } }
      ?.toMap()
      ?: emptyMap()
    return OutboxReason(code, params)
  }

  /**
   * The attribute values of a stored edit or server feature as
   * "name, value" lines. System keys (`_global_id`, `_observation_id`,
   * ...) are left out, long values are cut, and at most eight show.
   * Accepts a bare properties object or a GeoJSON Feature.
   */
  fun describeProperties(text: String?): List<Pair<String, String>> {
    if (text.isNullOrBlank()) return emptyList()
    val parsed = runCatching { json.parseToJsonElement(text) }.getOrNull()
    return describe(parsed)
  }

  private fun describe(element: JsonElement?): List<Pair<String, String>> {
    var obj = element as? JsonObject ?: return emptyList()
    (obj["properties"] as? JsonObject)?.let { obj = it }
    return obj.entries
      .filter { (k, v) -> !k.startsWith("_") && v !is JsonNull }
      .take(MAX_VALUES)
      .map { (k, v) -> k to shorten(v) }
  }

  private fun shorten(v: JsonElement): String {
    val text = when (v) {
      is JsonPrimitive -> v.contentOrNull ?: ""
      is JsonArray, is JsonObject -> v.toString()
    }
    return if (text.length > MAX_VALUE_LENGTH) text.take(MAX_VALUE_LENGTH - 1) + "…" else text
  }

  /** The literal JSON `null` (or nothing) means the feature is gone. */
  fun serverVersion(conflictCurrentJson: String?): ServerVersion {
    if (conflictCurrentJson.isNullOrBlank() || conflictCurrentJson == "null") return ServerVersion.Deleted
    val parsed = runCatching { json.parseToJsonElement(conflictCurrentJson) }.getOrNull()
    if (parsed == null || parsed is JsonNull) return ServerVersion.Deleted
    return ServerVersion.Values(describe(parsed))
  }
}
