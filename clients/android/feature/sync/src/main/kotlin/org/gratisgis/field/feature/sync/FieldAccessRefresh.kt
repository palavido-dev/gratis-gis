// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import java.time.Instant
import kotlinx.coroutines.withTimeoutOrNull
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.network.FieldAccessCheck

/**
 * Asks the portal what this account may do in a collection at the start of a sync, so the phone does not keep offering
 * what the portal now refuses (a layer the map turned to view only, a share that was taken away).
 *
 * Only an answer changes anything. A refusal, no answer at all (no connection, a server fault, an expired session) or a
 * slow answer leaves what the phone holds exactly as it was: a check that fails must never hide a button, show "not
 * allowed" or touch a queued record. Unsent work is never changed here; the portal decides each record when it is sent.
 */
object FieldAccessRefresh {
  /** The check waits this long. A slow link must not hold up the sync that follows it. */
  const val TIMEOUT_MS = 8_000L

  /**
   * The access to keep from the portal's reply, or null when nothing should change: any reply but an answer, an answer
   * that does not read as field access, or one that names no layer at all.
   */
  fun accessToKeep(reply: FieldAccessCheck?): CollectionFieldAccess? {
    val answered = reply as? FieldAccessCheck.Answered ?: return null
    return CollectionFieldAccess.decode(answered.json)?.takeIf { it.layers.isNotEmpty() }
  }

  /**
   * [layers] with Add turned off wherever [access] says this account may not add. It never turns Add on: that waits for
   * the next download, which reads the layer's own settings again.
   */
  fun withAddLowered(layers: List<org.gratisgis.field.core.database.LayerEntity>, access: CollectionFieldAccess): List<org.gratisgis.field.core.database.LayerEntity> =
    layers.mapNotNull { layer ->
      val entry = access.entry(layer.dataLayerId, layer.layerKey)
      if (entry != null && !entry.canAdd && layer.addable) layer.copy(addable = false) else null
    }

  /**
   * Asks, and hands what is worth keeping to [keep]. True when an answer was kept. Never throws except to cancel; a check
   * that fails, is refused or takes longer than [timeoutMs] keeps nothing.
   */
  suspend fun refresh(
    collectionId: String,
    timeoutMs: Long = TIMEOUT_MS,
    check: suspend (collectionId: String) -> FieldAccessCheck,
    keep: suspend (CollectionFieldAccess) -> Unit,
  ): Boolean {
    val reply = try {
      withTimeoutOrNull(timeoutMs) { check(collectionId) }
    } catch (e: kotlin.coroutines.cancellation.CancellationException) {
      throw e
    } catch (_: Throwable) {
      null
    }
    val access = accessToKeep(reply) ?: return false
    try {
      keep(access)
    } catch (e: kotlin.coroutines.cancellation.CancellationException) {
      throw e
    } catch (_: Throwable) {
      return false
    }
    return true
  }

  /** Keeps [access] where the details sheet and the drain read it, and turns Add off on layers it no longer allows. */
  suspend fun keepInDatabase(db: FieldDatabase, scope: AccountScope, collectionId: String, access: CollectionFieldAccess) {
    db.forms().upsert(
      FormEntity(
        id = CollectionFieldAccess.keyFor(collectionId, scope),
        schemaJson = access.encode(),
        requiredEngineVersion = null,
        cachedAt = Instant.now().toString(),
      ),
    )
    val lowered = withAddLowered(db.layers().forCollection(collectionId), access)
    if (lowered.isNotEmpty()) db.layers().upsertAll(lowered)
  }
}
