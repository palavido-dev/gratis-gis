// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.feature.camera.GalleryPhotoImporter
import org.gratisgis.field.feature.camera.PhotoSaver
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.camera.UnreadablePhotoException
import org.gratisgis.field.feature.forms.FieldEngineFormEngine
import org.gratisgis.field.feature.forms.FormSession
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.SubmitOutcome
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.forms.model.FormModel

data class FeatureEditState(
  val layerLabel: String = "",
  val model: FormModel? = null,
  val snapshot: FormSnapshot = FormSnapshot(),
  val busy: Boolean = true,
  val message: String? = null,
  /** The form needs a newer engine than this build carries. */
  val drainOnly: Boolean = false,
)

/**
 * One existing feature being edited through its form. The answers start
 * from the feature as the device holds it (cached copy plus its unsent
 * edits). Every decision about them (visible, required, calculated,
 * valid) is the engine's, reached through [FormSession]. On save the
 * values that changed go into one `update` row through [FeatureQueue], with
 * the `_observation_id` the feature was read at as its conflict guard.
 *
 * Photos taken in the form are held on the device until the save, then
 * released in the same step that queues the update; the drain sends them
 * ahead of the PATCH and adds them to the descriptors the record has.
 */
class FeatureEditViewModel(application: Application, private val ref: FeatureRef) : AndroidViewModel(application) {

  private val app get() = getApplication<Application>() as FieldApplication
  private val loader = FeatureLoader(app)
  private var loaded: LoadedFeature? = null
  private var session: FormSession? = null

  /** The properties the form opened with, to find what changed. */
  private var original: JsonObject = JsonObject(emptyMap())

  /** The descriptors each photo question already holds, which the form does not show. */
  private var existingPhotos: Map<String, List<JsonElement>> = emptyMap()

  private val _state = MutableStateFlow(FeatureEditState())
  val state: StateFlow<FeatureEditState> = _state

  @Volatile private var closed = false
  private var photoWatch: Job? = null
  private val answerLock = Mutex()

  init {
    viewModelScope.launch { load() }
  }

  private suspend fun load() {
    try {
      val feature = loader.load(ref) ?: error(app.getString(R.string.details_missing))
      loaded = feature
      val form = FormSchemas.forLayer(app, feature.layer)
      _state.update { it.copy(layerLabel = feature.layer.label) }
      if (form.tooNewMessage != null) {
        _state.update { it.copy(drainOnly = true, message = form.tooNewMessage) }
        return
      }
      val s = FormSession(form.schema, FieldEngineFormEngine(app.engine.await()))
      session = s
      // A photo left over from an edit that was never saved is not this edit's.
      app.blobStore.deleteHeldFormPhotos(
        feature.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId,
      )
      // The service's own columns (leading underscore) are not answers.
      original = JsonObject(feature.properties.filterKeys { !it.startsWith("_") })
      existingPhotos = s.photoIds.associateWith { (original[it] as? JsonArray)?.toList().orEmpty() }
      val initial = JsonObject(original + existingPhotos.mapValues { (_, old) -> JsonArray(old) })
      val snap = s.open(initial)
      _state.update { it.copy(model = s.model, snapshot = snap) }
      for (q in s.photoIds) app.photoResults.set(q, emptyList())
      photoWatch = viewModelScope.launch { app.photoResults.photos.collect { applyPhotos(s, it) } }
    } catch (t: Throwable) {
      _state.update { it.copy(message = t.message ?: t.toString()) }
    } finally {
      _state.update { it.copy(busy = false) }
    }
  }

  fun setAnswer(id: String, value: JsonElement?, raw: String?) {
    val s = session ?: return
    if (closed) return
    viewModelScope.launch {
      try {
        answerLock.withLock {
          if (closed) return@withLock
          val next = s.set(_state.value.snapshot, id, value, raw)
          _state.update { it.copy(snapshot = next, message = null) }
        }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /** A picture chosen from the gallery for a photo question: shrunk and stored like a camera photo. */
  fun addGalleryPhoto(questionKey: String, uri: android.net.Uri) {
    val feature = loaded ?: return
    viewModelScope.launch {
      try {
        val row = GalleryPhotoImporter(PhotoSaver(app.blobStore))
          .import(app.contentResolver, photoTarget(questionKey), feature.account, uri)
        app.photoResults.add(questionKey, row.id)
      } catch (_: UnreadablePhotoException) {
        _state.update { it.copy(message = app.getString(org.gratisgis.field.feature.forms.R.string.form_photo_unreadable)) }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /** What the camera needs to take a photo for [questionKey] of this feature. */
  fun photoTarget(questionKey: String) = PhotoTarget(
    collectionId = ref.collectionId,
    dataLayerId = ref.dataLayerId,
    layerKey = ref.layerKey,
    globalId = ref.globalId,
    questionKey = questionKey,
  )

  /** A photo question's answer is what the record already has, then the photos taken now. */
  private suspend fun applyPhotos(s: FormSession, held: Map<String, List<String>>) {
    if (closed) return
    for (q in s.photoIds) {
      val want = held[q].orEmpty()
      val have = AnswerCodec.toBlobIds(_state.value.snapshot.response[q])
      if (want != have) {
        val old = existingPhotos[q].orEmpty()
        setAnswer(q, JsonArray(old + want.map { JsonPrimitive(it) }), null)
      }
    }
  }

  /** The form's own remove button: the photo goes from the answer and from the device. */
  fun removePhoto(questionKey: String, blobId: String) {
    app.photoResults.remove(questionKey, blobId)
    viewModelScope.launch { runCatching { app.blobStore.delete(blobId) } }
  }

  /** Leave without saving: the photos taken for this edit go. */
  fun leave(onDone: () -> Unit) {
    viewModelScope.launch {
      closed = true
      photoWatch?.cancel()
      val feature = loaded
      if (feature != null) {
        runCatching {
          app.blobStore.deleteHeldFormPhotos(feature.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
        }
      }
      session?.photoIds?.forEach { app.photoResults.clear(it) }
      onDone()
    }
  }

  fun submit(onDone: () -> Unit) {
    val s = session ?: return
    val feature = loaded ?: return
    viewModelScope.launch {
      _state.update { it.copy(busy = true, message = null) }
      try {
        when (val out = s.submit(answerLock.withLock { _state.value.snapshot })) {
          is SubmitOutcome.Invalid -> _state.update { it.copy(snapshot = out.snapshot) }
          is SubmitOutcome.Valid -> {
            val changed = JsonObject(out.properties.filter { (k, v) -> !k.startsWith("_") && original[k] != v })
            if (changed.isEmpty() && out.blobs.isEmpty()) {
              _state.update { it.copy(message = app.getString(R.string.edit_no_changes)) }
              return@launch
            }
            // The photos may be sent now, in the step that queues the update:
            // before it, never after, or a drain between the two would send
            // the update without them.
            app.blobStore.release(feature.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
            loader.queueUpdate(ref, feature, changed, geometry = null)
            closed = true
            photoWatch?.cancel()
            for (q in s.photoIds) app.photoResults.clear(q)
            onDone()
          }
        }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      } finally {
        _state.update { it.copy(busy = false) }
      }
    }
  }

  override fun onCleared() {
    session?.photoIds?.forEach { app.photoResults.clear(it) }
    super.onCleared()
  }
}
