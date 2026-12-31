// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.tap

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.engine.CallResult
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.feature.sync.DeviceRuleRunnerHelper
import org.gratisgis.field.feature.sync.FeatureEdit
import org.gratisgis.field.feature.sync.FeatureQueue
import org.gratisgis.field.ui.ConfirmLocation
import org.gratisgis.field.ui.GpsRequirement
import org.gratisgis.field.ui.capture.FeatureStamps
import java.util.UUID

/** One record a tap made this session, newest first in [TapState.recent]. */
data class TapCaptured(val globalId: String, val label: String, val accuracyM: Double?, val belowRequirement: Boolean)

data class TapState(
  val buttons: List<TapButton> = emptyList(),
  val loaded: Boolean = false,
  val busy: Boolean = false,
  /** A short line over the board: why a tap did not save, or that a coarse fix was saved with a warning. */
  val message: String? = null,
  val recent: List<TapCaptured> = emptyList(),
  /** Buttons on a layer this person may not add to: shown as unavailable, never tapped into a refused record. */
  val noAdd: Set<String> = emptySet(),
  /** A tap waiting for the person to confirm the spot (the collection's confirm setting, or the button's own flag). */
  val confirming: TapConfirm? = null,
)

/** What the confirm card shows for the tap that is waiting. */
data class TapConfirm(val label: String, val accuracyM: Double?, val belowRequirement: Boolean)

/** A built, stamped, rule-checked record that is not queued yet. */
private class TapPrepared(
  val button: TapButton,
  val layer: org.gratisgis.field.core.database.LayerEntity,
  val owner: org.gratisgis.field.core.database.AccountScope,
  val geometry: kotlinx.serialization.json.JsonElement,
  val properties: JsonObject,
  val accuracyM: Double?,
  val flagged: Boolean,
  val required: Double?,
)

/**
 * Tap mode of one collection: the owner's board of tap buttons, and what one tap does. A tap builds the record
 * in the shared engine (`tap.build`: a point at the fix, the button's presets, the layer's GPS columns), then
 * saves it like any other record: stamps, the layer's rules, the queue. No form. A fix worse than the required
 * accuracy is saved with a warning and flagged in the data, the same rule as the form.
 */
class TapViewModel(application: Application, private val collectionId: String) : AndroidViewModel(application) {
  private val app get() = getApplication<Application>() as FieldApplication

  private val _state = MutableStateFlow(TapState())
  val state: StateFlow<TapState> = _state

  /** A record that Undo took back leaves the list of what was just captured. */
  private val onDiscarded: suspend (QueueEntity) -> Unit = { row ->
    _state.update { st -> st.copy(recent = st.recent.filterNot { it.globalId == row.globalId }) }
  }

  init {
    app.discardHooks.add(onDiscarded)
    viewModelScope.launch {
      // The board is read only from a copy that belongs to the signed-in account on this portal.
      val dataJson = withContext(Dispatchers.IO) { ownCollectionData() }
      val buttons = TapBoard.buttons(dataJson)
      val noAdd = withContext(Dispatchers.IO) { buttons.filter { !mayAdd(it) }.map { it.id }.toSet() }
      _state.update { it.copy(buttons = buttons, loaded = true, noAdd = noAdd) }
      // A sync stores a fresh answer from the portal: read the buttons again so one that became allowed (or refused) follows it.
      val scope = app.accountScope() ?: return@launch
      app.db.forms().observeCachedAt(org.gratisgis.field.feature.sync.CollectionFieldAccess.keyFor(collectionId, scope)).drop(1).collect {
        val again = withContext(Dispatchers.IO) { buttons.filter { !mayAdd(it) }.map { it.id }.toSet() }
        _state.update { st -> st.copy(noAdd = again) }
      }
    }
  }

  override fun onCleared() {
    app.discardHooks.remove(onDiscarded)
    super.onCleared()
  }

  /** The collection's data JSON when the copy on the phone belongs to the signed-in account, else null. */
  private suspend fun ownCollectionData(): String? {
    val scope = app.accountScope() ?: return null
    val row = app.db.collections().get(collectionId) ?: return null
    return if (scope.ownsCollection(row)) row.dataJson else null
  }

  /** The layer's own Add setting with this person's stored answer laid over it, the same as every other Add control. */
  private suspend fun mayAdd(button: TapButton): Boolean {
    val layer = app.db.layers().get(collectionId, button.dataLayerId, button.layerKey) ?: return true
    return org.gratisgis.field.feature.sync.CollectionFieldAccess.lowerAdd(app.db, collectionId, app.accountScope(), listOf(layer)).single().addable
  }

  private var pending: TapPrepared? = null

  /** The person confirmed the spot: the waiting tap is saved. */
  fun confirmSave() {
    val p = pending ?: return
    if (_state.value.busy) return
    viewModelScope.launch {
      _state.update { it.copy(busy = true) }
      try {
        pending = null
        _state.update { it.copy(confirming = null, message = commit(p)) }
      } catch (e: kotlin.coroutines.cancellation.CancellationException) {
        throw e
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      } finally {
        _state.update { it.copy(busy = false) }
      }
    }
  }

  /** The person turned the waiting tap down: nothing is saved. */
  fun confirmDiscard() {
    pending = null
    _state.update { it.copy(confirming = null) }
  }

  fun tap(button: TapButton) {
    if (_state.value.busy || _state.value.confirming != null) return
    viewModelScope.launch {
      _state.update { it.copy(busy = true, message = null) }
      try {
        _state.update { it.copy(message = save(button)) }
      } catch (e: kotlin.coroutines.cancellation.CancellationException) {
        throw e
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      } finally {
        _state.update { it.copy(busy = false) }
      }
    }
  }

  private fun str(id: Int, vararg args: Any): String = getApplication<Application>().getString(id, *args)

  /** Saves one record for [button]; returns the line to show, or null when nothing needs saying. */
  private suspend fun save(button: TapButton): String? {
    val owner = app.accountScope() ?: return str(R.string.tap_signed_out)
    val dataJson = withContext(Dispatchers.IO) { ownCollectionData() } ?: return str(R.string.tap_layer_gone, button.label)
    val layer = withContext(Dispatchers.IO) { app.db.layers().get(collectionId, button.dataLayerId, button.layerKey) }
      ?: return str(R.string.tap_layer_gone, button.label)
    if (!withContext(Dispatchers.IO) { mayAdd(button) }) return str(R.string.tap_no_add)
    val fix = app.locationSource.state.value.fix?.takeIf { !GpsBanners.isStale(it, app.locationSource.nowElapsedMs()) }
      ?: return str(R.string.tap_need_fix)
    val engine = app.engine.await()
    val collectionM = GpsRequirement.requiredM(dataJson)
    val userM = app.settings.gpsRequiredM

    val built = engine.call(
      "tap.build",
      buildJsonObject {
        put(
          "button",
          buildJsonObject {
            put("id", button.id)
            put("label", button.label)
            put("dataLayerId", button.dataLayerId)
            put("layerKey", button.layerKey)
            put("values", button.values)
          },
        )
        put("fields", Json.parseToJsonElement(layer.fieldsJson))
        put("fix", fix.toEngineJson())
        put("collectionRequiredM", collectionM?.let { JsonPrimitive(it) } ?: JsonNull)
        put("userRequiredM", userM?.let { JsonPrimitive(it) } ?: JsonNull)
      },
    )
    val result = when (built) {
      is CallResult.Ok -> built.result.jsonObject
      is CallResult.Error -> error("${built.code}: ${built.message}")
    }
    val geometry = result["geometry"] ?: error("tap.build returned no geometry")
    val properties = result["properties"]?.jsonObject ?: JsonObject(emptyMap())
    val flagged = (result["verdict"] as? JsonObject)?.get("flag")?.let { (it as? JsonPrimitive)?.content == "true" } == true
    val required = (result["requiredM"] as? JsonPrimitive)?.content?.toDoubleOrNull()

    val stamped = FeatureStamps.submission(engine, layer, properties, owner.userId)
    // The layer's calculation and check rules. A check that blocks refuses the tap with its message; the portal
    // runs the same rules and has the last word. A check that only warns does not hold a tap up.
    val ruled = DeviceRuleRunnerHelper.run(app.db, app.portal, engine, collectionId, layer, stamped, "create")
    if (ruled != null && ruled.blocked.isNotEmpty()) return ruled.blocked.joinToString(" ")
    val finalProps = ruled?.properties ?: stamped

    val prepared = TapPrepared(button, layer, owner, geometry, finalProps, fix.accuracyM, flagged, required)
    // The same "confirm location after capture" as My location: the collection's setting, or the button's own flag.
    if (button.confirmOnMap || ConfirmLocation.enabled(dataJson)) {
      pending = prepared
      _state.update { it.copy(confirming = TapConfirm(button.label, fix.accuracyM, flagged)) }
      return null
    }
    return commit(prepared)
  }

  /** Queues the record and sets what Undo takes back; returns the line to show, or null. */
  private suspend fun commit(p: TapPrepared): String? {
    val button = p.button
    val layer = p.layer
    val owner = p.owner
    val geometry = p.geometry
    val finalProps = p.properties
    val flagged = p.flagged
    val required = p.required
    val engine = app.engine.await()
    val accuracyM = p.accuracyM
    val globalId = UUID.randomUUID().toString()
    // Before the insert is queued, so the drain that the queue change starts sees the Undo window and waits it out.
    app.lastCapture.value = FieldApplication.LastCapture(collectionId, layer.dataLayerId, layer.layerKey, globalId)
    try {
      FeatureQueue(app.db, engine).enqueue(
        FeatureEdit(
          collectionId = collectionId,
          op = "insert",
          dataLayerId = layer.dataLayerId,
          layerKey = layer.layerKey,
          globalId = globalId,
          geometry = geometry,
          properties = finalProps,
          schemaHash = layer.schemaHash,
          ownerUserId = owner.userId,
          portal = owner.portal,
        ),
      )
    } catch (t: Throwable) {
      app.lastCapture.value = null
      throw t
    }
    _state.update {
      it.copy(recent = (listOf(TapCaptured(globalId, button.label, accuracyM, flagged)) + it.recent).take(RECENT))
    }
    return if (flagged) {
      if (required != null && accuracyM != null) {
        str(R.string.tap_saved_coarse, button.label, accuracyM.toInt(), required.toInt())
      } else str(R.string.tap_saved_no_accuracy, button.label)
    } else null
  }

  private companion object {
    const val RECENT = 8
  }
}
