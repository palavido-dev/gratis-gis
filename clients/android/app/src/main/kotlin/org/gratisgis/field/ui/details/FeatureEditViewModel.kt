// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import android.app.Application
import android.net.Uri
import android.provider.OpenableColumns
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.engine.OversizedInline
import org.gratisgis.field.feature.camera.FileTooLargeException
import org.gratisgis.field.feature.camera.GalleryPhotoImporter
import org.gratisgis.field.feature.camera.MediaSaver
import org.gratisgis.field.feature.camera.LAYER_ATTACHMENTS_KEY
import org.gratisgis.field.feature.camera.PhotoSaver
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.camera.UnreadablePhotoException
import org.gratisgis.field.feature.forms.FieldEngineFormEngine
import org.gratisgis.field.feature.forms.FormSession
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.EditDraftKeys
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.feature.forms.SubmitOutcome
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.forms.model.EntryIds
import org.gratisgis.field.feature.forms.model.EntryPaths
import org.gratisgis.field.feature.forms.model.FormModel
import org.gratisgis.field.feature.forms.model.ResponsePath
import org.gratisgis.field.feature.forms.ui.BlobInfo
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.map

data class FeatureEditState(
  val layerLabel: String = "",
  val model: FormModel? = null,
  val snapshot: FormSnapshot = FormSnapshot(),
  val busy: Boolean = true,
  val message: String? = null,
  /** The form needs a newer engine than this build carries. */
  val drainOnly: Boolean = false,
  /** Blob ids of photos added to this record itself (not to a question), held until Save. */
  val attachments: List<String> = emptyList(),
  /** False when the layer's schema turns attachments off: no photo may be added. */
  val canAttach: Boolean = true,
  /** How many photos and files the record already has on the server, when it could be asked; null when unknown (offline). */
  val existingAttachments: Int? = null,
  /** The ones of those that can be deleted here (a form photo answer goes by editing its question, so it is not listed). */
  val existingItems: List<org.gratisgis.field.feature.forms.ui.ExistingAttachment> = emptyList(),
  /** What the device holds for each photo the form shows, by blob id. */
  val blobs: Map<String, BlobInfo> = emptyMap(),
  /** The names of the files each file question already holds on the record, in order (what Remove acts on). */
  val storedFiles: Map<String, List<String>> = emptyMap(),
  /** Repeating sections that hold a picture too big for this phone: shown as they are and not editable here. */
  val lockedRepeats: Set<String> = emptySet(),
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
class FeatureEditViewModel(
  application: Application,
  private val ref: FeatureRef,
  /** What an earlier run of this edit left behind (see [persist]); null for a fresh edit. */
  private val restored: String? = null,
  /** The id this edit began with, kept in saved state beside [restored], so a restored screen still knows its own row. */
  private val restoredEditId: String? = null,
  private val persistEditId: (String?) -> Unit = {},
  /**
   * Called with the edit in progress (answers, photos taken, record photos)
   * as text whenever it changes, and with null when it ends. The screen
   * keeps the text in saved state, so a killed process does not lose it.
   */
  private val persistState: (String?) -> Unit = {},
) : AndroidViewModel(application), org.gratisgis.field.ui.formcapture.ShapeHost {

  /** Drawings in progress: kept here so a rotation never loses them (see SketchDrafts). */
  val sketchDrafts = org.gratisgis.field.feature.forms.ui.SketchDrafts()

  /** Paths and areas being drawn: kept here so backing out of the map does not lose the points. */
  override val shapeDrafts = org.gratisgis.field.ui.formcapture.ShapeDraftStore(viewModelScope)

  /** Walking a path or area: owned here, not by the map screen, so it goes on with the phone locked or another app open. */
  override val shapeWalker = org.gratisgis.field.feature.capture.ShapeWalker(
    scope = viewModelScope,
    location = app.locationSource,
    keepAlive = org.gratisgis.field.ui.formcapture.walkKeepAlive(getApplication()),
    requiredAccuracyM = {
      runCatching {
        val collectionM = org.gratisgis.field.ui.GpsRequirement.requiredM(app.db.collections().get(ref.collectionId)?.dataJson)
        org.gratisgis.field.feature.capture.FieldEnginePlacement { app.engine.await() }.judge(null, collectionM, app.settings.gpsRequiredM).requiredM
      }.getOrNull()
    },
    policy = { org.gratisgis.field.ui.formcapture.walkPolicy(app) },
    owner = app.accountScope()?.userId,
    onPoints = { key, points -> shapeDrafts.hold(key, points) },
  )
  override val mapRepository get() = app.mapRepository
  override val pickNames get() = app.pickNames
  override val pickAccount: String? get() = app.pickAccount()
  override val online get() = app.connectivity.online
  override val mapCollectionId: String get() = ref.collectionId

  /** The receiver's position for a path or area, with the requirement it fails (see [ShapeHere]). */
  override suspend fun here(): org.gratisgis.field.ui.formcapture.ShapeHere? {
    val fix = app.locationSource.state.value.fix ?: return null
    if (org.gratisgis.field.core.location.GpsBanners.isStale(fix, app.locationSource.nowElapsedMs())) return null
    val verdict = runCatching {
      val collectionM = org.gratisgis.field.ui.GpsRequirement.requiredM(app.db.collections().get(ref.collectionId)?.dataJson)
      org.gratisgis.field.feature.capture.FieldEnginePlacement { app.engine.await() }.judge(fix.accuracyM, collectionM, app.settings.gpsRequiredM)
    }.getOrNull()
    val loose = verdict?.takeIf { it.flag }?.requiredM
    return org.gratisgis.field.ui.formcapture.ShapeHere(fix.lat, fix.lon, fix.accuracyM, loose)
  }

  /** The receiver's latest position, or null with no fix (an old fix is no fix). */
  override fun currentLocation(): Pair<Double, Double>? {
    val fix = app.locationSource.state.value.fix ?: return null
    if (org.gratisgis.field.core.location.GpsBanners.isStale(fix, app.locationSource.nowElapsedMs())) return null
    return fix.lat to fix.lon
  }

  override fun answerAt(path: String): JsonElement? = org.gratisgis.field.feature.forms.model.ResponsePath.get(_state.value.snapshot.response, path)

  override fun shapeDrawn(questionKey: String, answer: JsonElement?) {
    shapeDrafts.hold(questionKey, null)
    setAnswer(questionKey, answer, null)
  }

  /** Where the edit in progress is kept on the phone, once the record is known; null before that. */
  private var draftKey: String? = null

  /** The key this screen told [EditDrafts] it has open, so it is told again when the screen goes. */
  private var openedKey: String? = null

  /** The record as the edit began, kept with the edit so a resumed one is judged against that version. */
  private var draftBase: Pair<String?, JsonObject>? = null

  /**
   * Keep the edit in progress (text) or clear it (null): in saved state for a rotation or a killed process, and in the
   * database so it is still there after the app is closed.
   */
  private fun persist(text: String?) {
    // The form holds the kept edit's answers only once it has opened. Before that a save (or a clear: a form with nothing
    // changed clears the kept edit) would act on an empty form and replace or remove the edit that is being brought back.
    if (!opened) return
    persistState(text)
    // Once the save is queued the kept edit is on its way out: a late change must not write it back.
    if (saving && text != null) return
    val key = draftKey ?: return
    val base = draftBase
    EditDrafts.keepOurs(
      app.db, key, draftTail ?: return, editId,
      if (text == null || base == null) null else EditDrafts.Draft(text, base.first, base.second, draftHash),
    ) { at -> placed(at) }
  }

  /** The id of this edit, chosen when it begins (or its stored row's, or the saved state's) and written into every row it keeps. */
  private var editId: String = restoredEditId ?: EditDrafts.newEditId()

  /** The part of the kept edit's key after the portal, to find the same record's edit under another address. */
  private var draftTail: String? = null

  @Volatile private var toldElsewhere = false

  private fun placed(at: EditDrafts.Where) {
    // Another version of this record's edit stands where this one was: it is left alone, and the person is told once.
    if (at != EditDrafts.Where.Here && !toldElsewhere) {
      toldElsewhere = true
      _state.update { it.copy(message = app.getString(R.string.edit_draft_elsewhere)) }
    }
  }

  /** The form's version when the kept edit began, so a form that changed since can be said. */
  private var draftHash: String? = null

  /** The form has its answers (the record's, or the kept edit's over them): from here the kept edit may be written. */
  @Volatile private var opened = false

  /** The save has started: nothing writes the kept edit again. */
  @Volatile private var saving = false

  /** A kept edit is there but could not be read: it and its files are left exactly as they are. */
  private var draftUnreadable = false

  /** The key of the unreadable kept edit: a confirmed discard removes it. */
  private var unreadableKey: String? = null

  /** The portal confirmed the record is deleted and the person's unsaved edit is still held: it goes only when they say so. */
  private var deletedDraft: Pair<AccountScope, String>? = null

  private val app get() = getApplication<Application>() as FieldApplication
  private val loader = FeatureLoader(app)
  private var loaded: LoadedFeature? = null

  private var session: FormSession? = null

  /** The properties the form opened with, to find what changed. */
  private var original: JsonObject = JsonObject(emptyMap())

  /** The record a warn check last stopped the save on: saving that same record again goes through. */
  private var warnedRecord: String? = null

  /** The descriptors each photo question already holds, which the form does not show. */
  private var existingPhotos: Map<String, List<JsonElement>> = emptyMap()

  /** The answers as the form first showed them, to tell whether the person changed anything. */
  private var baseline: JsonObject = JsonObject(emptyMap())

  /** Which questions were visible when the form opened. */
  private var statesAtOpen: Map<String, org.gratisgis.field.feature.forms.QuestionState> = emptyMap()

  /**
   * Set the moment the person acts, before the engine has answered, so a Back
   * pressed right after typing still sees an edit in progress.
   */
  @Volatile private var touched = false

  private val _state = MutableStateFlow(FeatureEditState())
  val state: StateFlow<FeatureEditState> = _state

  @Volatile private var closed = false
  private var photoWatch: Job? = null
  private var blobWatch: Job? = null
  private val answerLock = Mutex()

  init {
    // The drawings of this edit are saved as they come, so a walk survives the app being killed.
    app.accountScope()?.let { account ->
      val id = "edit-${ref.collectionId}-${ref.dataLayerId}-${ref.layerKey}-${ref.globalId}"
      shapeDrafts.attach(
        org.gratisgis.field.ui.formcapture.ShapeDraftFile.forScope(java.io.File(app.filesDir, "shape-drafts"), id) { "${account.userId}@${account.portal}" },
      )
    }
    viewModelScope.launch { load() }
  }

  private suspend fun load() {
    try {
      val result = loader.loadResult(ref)
      val current = (result as? FeatureResult.Found)?.feature
      if (current == null) {
        // Not loaded is not deleted: a removed download, no account, a download under way or no connection all keep the
        // person's unsaved edit. Only the portal saying the record is gone is told, and even then it stays until they say.
        val account = app.accountScope()
        if (result is FeatureResult.Deleted && account != null) {
          val key = EditDrafts.key(account, ref)
          if (EditDrafts.find(app.db, key) != EditDrafts.Found.None) {
            deletedDraft = account to key
            _state.update { it.copy(message = app.getString(R.string.edit_deleted_with_draft)) }
            return
          }
        }
        error(app.getString(R.string.details_missing))
      }
      // An edit left unsaved when the screen or the app closed comes back, with the version of the record it began on.
      val key = EditDrafts.key(current.account, ref)
      // The row is always read, also when the screen comes back from saved state after the system closed the app: an
      // unreadable row is then still never taken over. A readable one is not used then, the restored text is newer.
      val read = EditDrafts.find(app.db, key)
      // A long edit is not in saved state (only the marker is): the database copy is the edit, and it is the same session's,
      // so the person is not told it came back.
      val longRestore = restored == SavedEditText.IN_DATABASE
      val restoredText = restored.takeIf { !longRestore }
      val found = if (restoredText == null || read is EditDrafts.Found.Unreadable) read else EditDrafts.Found.None
      draftUnreadable = found is EditDrafts.Found.Unreadable
      if (draftUnreadable) {
        unreadableKey = key
      }
      // A kept edit that cannot be read is never overwritten or removed.
      if (!draftUnreadable) {
        draftKey = key
        draftTail = EditDraftKeys.tail(current.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
        // The id of this edit: the saved state's when restored, else the stored row's, else a new one. A stored row from before ids
        // were kept becomes this screen's own now. Saved state hears it before anything is written.
        val stored = (read as? EditDrafts.Found.Readable)?.draft
        if (restoredEditId == null && stored?.editId != null) editId = stored.editId!!
        persistEditId(editId)
        // A row from before ids is this screen's own when the screen began from it, or when it holds exactly the restored text. A
        // restored screen that finds a different one cannot tell it from a version the Outbox switched in, so it leaves it alone.
        if (stored != null && stored.editId == null && EditDrafts.claimsLegacyRow(stored.edit, restored, restoredText)) {
          runCatching { EditDrafts.claim(app.db, key, editId) }
        }
        // While this screen is open it owns the key: swapping the versions behind it would let its next save overwrite one.
        EditDrafts.markOpen(key)
        openedKey = key
      }
      val kept = (found as? EditDrafts.Found.Readable)?.draft
      draftHash = kept?.schemaHash ?: current.layer.schemaHash
      val feature = if (kept != null) current.copy(properties = kept.properties, observationId = kept.base) else current
      // The kept copy never holds a picture too big for this phone: its row must stay readable (a window of about 2 MB).
      draftBase = feature.observationId to OversizedInline.strip(feature.properties)
      loaded = feature
      org.gratisgis.field.ui.formcapture.FormLoadHooks.beforeEditOpen?.invoke()
      val form = FormSchemas.forLayer(app, feature.layer)
      _state.update { it.copy(layerLabel = feature.layer.label, canAttach = feature.layer.attachmentsEnabled) }
      if (form.tooNewMessage != null) {
        _state.update { it.copy(drainOnly = true, message = form.tooNewMessage) }
        return
      }
      // A choice question's choices come from its pick list, asked for now when the phone lacks it, as for a new record.
      val s = FormSession(org.gratisgis.field.ui.formcapture.PickListSchemas.resolve(app, form.schema), FieldEngineFormEngine(app.engine.await()))
      session = s
      // A form with its own photo question is where photos go: the record's own section only lists and deletes what it has.
      if (s.photoIds.isNotEmpty()) _state.update { it.copy(canAttach = false) }
      // A clip that finished while the app was away went into the screen's own stored row: its photos are joined into the restored text.
      val storedOwn = (read as? EditDrafts.Found.Readable)?.draft?.takeIf { it.editId == editId }
      val alive = storedOwn?.let { runCatching { app.db.blobs().getAll(EditDrafts.photoIds(it.edit).toList()).map { b -> b.id }.toSet() }.getOrDefault(emptySet()) }.orEmpty()
      val restoredJoined = restoredText?.let { text -> storedOwn?.let { EditDrafts.withLateClips(text, it.edit) { id -> id in alive } } ?: text }
      val back = (restoredJoined ?: kept?.edit)?.let { runCatching { Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
      if (draftUnreadable) _state.update { it.copy(message = app.getString(R.string.edit_draft_unreadable)) }
      if (kept != null && back != null && !longRestore) {
        val changed = kept.schemaHash != null && kept.schemaHash != feature.layer.schemaHash
        _state.update { it.copy(message = app.getString(if (changed) R.string.edit_resumed_changed_form else R.string.edit_resumed)) }
      }
      // An edit was under way (saved state says so) but its database copy is missing or unreadable: the photos held for it are
      // kept, not swept as left over, and the person is told it could not be brought back.
      if (longRestore && back == null) {
        _state.update { it.copy(message = app.getString(R.string.edit_long_not_restored)) }
      }
      if (back == null && !draftUnreadable && !longRestore) {
        // A photo left over from an edit that was never saved is not this edit's.
        app.blobStore.deleteHeldFormPhotos(
          feature.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId,
        )
        app.blobStore.deleteHeldAttachments(
          feature.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId,
        )
      }
      // The service's own columns (leading underscore) are not answers.
      // A picture too big for this phone (a sketch drawn on the web) is a stand-in here, whether the record came from the
      // downloaded copy or straight from the portal, so no copy of the answers kept for this edit ever holds it whole.
      original = JsonObject(OversizedInline.strip(feature.properties).filterKeys { !it.startsWith("_") })
      // A repeat is sent whole, so one holding a stand-in cannot be edited without overwriting the real pictures.
      val lockedRepeats = OversizedInline.lockedKeys(original)
      existingPhotos = s.blobIds.associateWith { photoList(original[it]) }
      val initial = JsonObject(original.filterValues { it !is JsonNull } + existingPhotos.mapValues { (_, old) -> JsonArray(old) })
      // What the record holds: a path or area left as it is is not checked again.
      s.stored = original
      val first = s.open(initial)
      baseline = first.response
      statesAtOpen = first.states
      val answers = back?.get("answers") as? JsonObject
      // A restored edit remembers which stored files the person took off: they are the ones the saved answer no longer holds.
      if (answers != null) {
        existingPhotos = existingPhotos.mapValues { (q, old) -> (answers[q] as? JsonArray)?.filter { it is JsonObject } ?: old }
      }
      publishStored()
      // The ids of the entries the kept edit had, so a recording that ends later still finds its entry; an edit kept before
      // they were stored gets them as it opens.
      val snap = if (answers != null) s.open(answers, EntryIds.fromJson(back.get("entryIds")), EntryIds.lineageOf(back.get("entryIdsLineage"))) else first
      _state.update { it.copy(model = s.model, snapshot = snap, lockedRepeats = lockedRepeats) }
      opened = true
      val heldPhotos = back?.get("photos") as? JsonObject
      for (q in s.blobIds) app.photoResults.set(q, ids(heldPhotos?.get(q)))
      // The files held for the entries of a repeating group, each under its answer's path. The ones a waiting write of
      // this record names are not new in this edit.
      val entryHeld = s.blobSlots(snap.response).filter { it.path.contains('[') }.associate { it.path to AnswerCodec.toBlobIds(ResponsePath.get(snap.response, it.path)) }
      for ((path, held) in entryHeld) app.photoResults.set(path, held)
      if (back == null) queuedBlobIds = entryHeld.values.flatten().toSet()
      // Files an earlier edit of this record queued and that are still on the phone show again, as they do on iPhone: they
      // can be removed and count against a question's cap. They are not new files for this edit.
      if (back == null) {
        val queuedFiles = app.db.blobs().forFeature(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId).filter {
          it.fieldKey != null && feature.account.let { a -> a.userId == it.ownerUserId } &&
            it.state in setOf(BlobStates.PENDING, BlobStates.UPLOADING)
        }
        queuedBlobIds = queuedBlobIds + queuedFiles.map { it.id }.toSet()
        for (b in queuedFiles) app.photoResults.add(b.fieldKey!!, b.id)
      }
      app.photoResults.set(LAYER_ATTACHMENTS_KEY, ids(back?.get("attachments")))
      // From now this record's form is the one photos are added to.
      openedRecord = org.gratisgis.field.feature.camera.PhotoTarget.recordKey(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
        .also {
          // A recording that ends while this form is open finds its entry by id, wherever the entry is by then. The
          // resolver is given with the opening, so the form is never open without it.
          app.photoResults.openRecord(it, org.gratisgis.field.feature.camera.ClipResolver { t ->
            org.gratisgis.field.ui.formcapture.LateClips.resolveOpen(_state.value.snapshot, t)
          })
        }
      photoWatch = viewModelScope.launch {
        app.photoResults.photos.collect {
          if (closed) return@collect
          val mine = it[LAYER_ATTACHMENTS_KEY].orEmpty()
          if (mine != _state.value.attachments) _state.update { st -> st.copy(attachments = mine) }
          applyPhotos(s, it)
          publishStored()
          save()
        }
      }
      watchBlobs(s)
      countExisting(feature)
    } catch (t: Throwable) {
      _state.update { it.copy(message = t.message ?: t.toString()) }
    } finally {
      _state.update { it.copy(busy = false) }
    }
  }

  /** Keep [FeatureEditState.blobs] in step with the photos the answers and the record's own list name. */
  @OptIn(ExperimentalCoroutinesApi::class)
  private fun watchBlobs(s: FormSession) {
    blobWatch = viewModelScope.launch {
      _state
        .map { st -> (s.blobSlots(st.snapshot.response).flatMap { AnswerCodec.toBlobIds(ResponsePath.get(st.snapshot.response, it.path)) } + st.attachments).distinct().sorted() }
        .distinctUntilChanged()
        .flatMapLatest { ids -> app.blobStore.observe(ids) }
        .collect { rows ->
          _state.update { st ->
            st.copy(blobs = rows.associate { it.id to BlobInfo(it.fileName, it.mimeType, it.sizeBytes, it.filePath) })
          }
        }
    }
  }

  /** Best effort: the form says how many attachments the record already has, so it does not read as empty. */
  private fun countExisting(feature: LoadedFeature) {
    // A feature that is not on the server yet has none there; offline there is nobody to ask.
    if (feature.observationId == null || !app.connectivity.online.value) return
    val client = app.portal ?: return
    viewModelScope.launch {
      val list = runCatching { client.listAttachments(ref.dataLayerId, ref.layerKey, ref.globalId) }.getOrNull()
      if (list != null && !closed) {
        // Not the ones already deleted here and waiting to be sent, and not a form photo answer (it has its own question).
        val hidden = app.db.attachmentDeletes().forFeature(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
          .filter { feature.account.ownsAttachmentDelete(it) }.map { it.id }.toSet()
        val answers = FeaturePhotos.descriptors(feature.properties).map { FeaturePhotos.storageTail(it.key.ifBlank { it.url }) }.toSet()
        val shown = list.filter { it.id !in hidden }
        val items = shown
          .filter { a -> a.storageUrl?.let { FeaturePhotos.storageTail(it) } !in answers }
          .map { org.gratisgis.field.feature.forms.ui.ExistingAttachment(it.id, it.fileName) }
        _state.update { it.copy(existingAttachments = items.size, existingItems = items) }
      }
    }
  }

  /** Delete a photo the record already has, after the person confirmed: it leaves the list now and is sent when the phone is online. */
  fun deleteExisting(id: String) {
    val item = _state.value.existingItems.firstOrNull { it.id == id } ?: return
    val account = loaded?.account ?: return
    _state.update { st -> st.copy(existingItems = st.existingItems.filterNot { it.id == id }, existingAttachments = st.existingAttachments?.minus(1)?.coerceAtLeast(0)) }
    viewModelScope.launch {
      try {
        FeaturePhotos.queueDelete(app, ref, account, id, item.name)
      } catch (t: Throwable) {
        _state.update { st -> st.copy(existingItems = st.existingItems + item, existingAttachments = st.existingAttachments?.plus(1), message = t.message ?: t.toString()) }
      }
    }
  }

  /** The files a waiting edit of this record already holds on the phone (shown again, but not new in this edit). */
  private var queuedBlobIds: Set<String> = emptySet()

  /** The files this edit adds: what the form holds, less what an earlier waiting edit already carries. */
  private fun newFiles(blobs: Map<String, List<String>>): Map<String, List<String>> =
    blobs.mapValues { (_, ids) -> ids.filter { it !in queuedBlobIds } }.filterValues { it.isNotEmpty() }

  /** The holder keys (answer paths) of the files held for the entries of a repeating group in the form as it stands. */
  private fun entryHolderKeys(): List<String> {
    val s = session ?: return emptyList()
    return s.blobSlots(_state.value.snapshot.response).filter { it.path.contains('[') }.map { it.path }
  }

  /** The descriptors of the files the record already holds at an entry's answer [path], as the person has left them. */
  private fun storedAt(path: String): List<JsonElement> =
    (ResponsePath.get(_state.value.snapshot.response, path) as? JsonArray)?.filter { it is JsonObject }.orEmpty()

  /**
   * A shot of this record may still be on its way to the form (the person came back from the camera and pressed Submit
   * or Back at once). Wait for it, for at most ten seconds, so the photo arrives in an open form and goes with the
   * record or into its draft. Normally this takes well under a second.
   */
  private suspend fun waitForShots() {
    val s = session ?: return
    val record = openedRecord ?: return
    if (app.photoResults.pendingShots(record) == 0) return
    val note = app.getString(R.string.photo_saving)
    _state.update { it.copy(message = note) }
    app.photoResults.awaitShots(record, PHOTO_WAIT_MS)
    // The form follows the list in its own time: let it take what arrived.
    kotlinx.coroutines.withTimeoutOrNull(2_000) {
      while (s.blobIds.any { q -> AnswerCodec.toBlobIds(_state.value.snapshot.response[q]) != app.photoResults.photos.value[q].orEmpty() }) {
        kotlinx.coroutines.delay(20)
      }
    }
    _state.update { if (it.message == note) it.copy(message = null) else it }
  }

  /** A submit is under way, from the moment it is asked for: a second one (voice "done" said twice) and a leave wait for it to end. */
  @Volatile private var submitting = false

  /** The record whose form this is, once it has opened. */
  private var openedRecord: String? = null

  private fun clearHolder() {
    openedRecord?.let { app.photoResults.closeRecord(it) }
    session?.blobIds?.forEach { app.photoResults.clear(it) }
    entryHolderKeys().forEach { app.photoResults.clear(it) }
    app.photoResults.clear(LAYER_ATTACHMENTS_KEY)
  }

  fun setAnswer(id: String, value: JsonElement?, raw: String?) {
    val s = session ?: return
    if (closed) return
    touched = true
    viewModelScope.launch {
      try {
        answerLock.withLock {
          if (closed) return@withLock
          val next = s.set(_state.value.snapshot, id, value, raw)
          _state.update { it.copy(snapshot = next, message = null) }
          save()
        }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  private fun ids(el: JsonElement?): List<String> =
    (el as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }.orEmpty()

  /** True when the person has changed an answer or added a photo since the form opened. */
  fun isDirty(): Boolean = !closed && (
    // A kept edit for a record the portal deleted: Back asks before it is thrown away.
    deletedDraft != null ||
    // An unreadable kept edit goes only after the person confirms.
    draftUnreadable ||
    touched ||
      _state.value.snapshot.response != baseline ||
      _state.value.attachments.isNotEmpty() ||
      session?.blobIds.orEmpty().any { app.photoResults.photos.value[it].orEmpty().any { id -> id !in queuedBlobIds } } ||
      entryHolderKeys().any { app.photoResults.photos.value[it].orEmpty().any { id -> id !in queuedBlobIds } }
    )

  /** Saving or leaving is under way: Back must not start a second way out. */
  val isBusy: Boolean get() = _state.value.busy

  /** Hand the edit in progress to [persist], or clear it when nothing has changed. */
  private fun save() {
    val s = session ?: return
    if (closed) return
    if (!isDirty()) {
      persist(null)
      return
    }
    persist(editText(s))
  }

  /** The edit as it stands (answers, photos taken, record photos) as text, to keep it. */
  private fun editText(s: FormSession): String {
    val photos = app.photoResults.photos.value
    return buildJsonObject {
      put("answers", _state.value.snapshot.response)
      put("entryIds", EntryIds.toJson(_state.value.snapshot.entryIds))
      put("entryIdsLineage", JsonPrimitive(_state.value.snapshot.entryLineage))
      put("photos", buildJsonObject { for (q in s.blobIds) photos[q]?.let { l -> put(q, JsonArray(l.map { JsonPrimitive(it) })) } })
      put("attachments", JsonArray(_state.value.attachments.map { JsonPrimitive(it) }))
    }.toString()
  }

  /**
   * The engine refused the edit and a required choice question waits only for a pick list the phone lacks. Ask for it:
   * if it arrived, its choices go into the open form where it stands (the record and the version the edit began on are
   * not read again, so the normal conflict check still guards the save); if not, the form stays open and the person is
   * told the change is not saved yet.
   */
  private suspend fun healAfterRefusal() {
    val s = session ?: return
    val ids = org.gratisgis.field.feature.forms.WebOnlyQuestions.listsWaitedFor(
      org.gratisgis.field.feature.forms.WebOnlyQuestions.of(s.model, _state.value.snapshot),
    )
    if (ids.isEmpty()) return
    val schemas = org.gratisgis.field.ui.formcapture.PickListSchemas
    schemas.heal(app, ids)
    if (schemas.allHeld(app, ids)) {
      answerLock.withLock {
        s.fillPickLists(schemas.choicesOf(app, s.pendingPickListIds()))
        val next = s.recalculate(_state.value.snapshot)
        _state.update { it.copy(model = s.model, snapshot = next) }
      }
      return
    }
    _state.update { it.copy(message = app.getString(org.gratisgis.field.feature.forms.R.string.form_edit_list_missing)) }
  }

  /** A picture chosen from the gallery for a photo question: shrunk and stored like a camera photo. */
  fun addGalleryPhotos(questionKey: String, uris: List<android.net.Uri>) {
    val feature = loaded ?: return
    touched = true
    viewModelScope.launch {
      try {
        val importer = GalleryPhotoImporter(PhotoSaver(app.blobStore))
        // A photo question holds its author's maxCount (one when unset), counting what the record already has.
        val cap = photoRoom(questionKey)
        val room = cap?.let { (it - app.photoResults.photos.value[questionKey].orEmpty().size).coerceAtLeast(0) }
        val take = if (room == null) uris.take(GalleryPhotoImporter.MAX_PICK) else uris.take(room)
        if (room != null && uris.size > room) {
          _state.update { it.copy(message = app.getString(org.gratisgis.field.feature.forms.R.string.form_photo_limit)) }
        }
        // One unreadable picture does not stop the rest of a multi-pick.
        for (uri in take) {
          try {
            val row = importer.import(app.contentResolver, photoTarget(questionKey), feature.account, uri)
            app.photoResults.add(questionKey, row.id)
          } catch (_: UnreadablePhotoException) {
            _state.update { it.copy(message = app.getString(org.gratisgis.field.feature.forms.R.string.form_photo_unreadable)) }
          }
        }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /** A signature was drawn: keep the PNG as the question's attachment. */
  fun saveSignature(questionKey: String, png: ByteArray) {
    val feature = loaded ?: return
    touched = true
    viewModelScope.launch {
      try {
        val row = MediaSaver(app.blobStore).saveBytes(photoTarget(questionKey), feature.account, png, "png", "image/png", "signature.png")
        app.photoResults.add(questionKey, row.id)
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /** How many more recordings or files question [questionKey] takes (its count less what the record already holds), or null for any. */
  fun fileRoom(questionKey: String): Int? = if (_state.value.model?.fileCap(questionKey) == null) null else photoRoom(questionKey)

  /** A file the person picked for a file question: copied into app-private storage and added to the answer. */
  fun addPickedFile(questionKey: String, uri: Uri) {
    val feature = loaded ?: return
    touched = true
    viewModelScope.launch {
      try {
        val room = fileRoom(questionKey)
        if (room != null && app.photoResults.photos.value[questionKey].orEmpty().size >= room) {
          _state.update { it.copy(message = app.getString(org.gratisgis.field.feature.forms.R.string.form_file_limit)) }
          return@launch
        }
        var name: String? = null
        app.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
          if (c.moveToFirst()) name = c.getString(0)
        }
        val mime = app.contentResolver.getType(uri) ?: "application/octet-stream"
        // The question's own cap, never above the portal's, as the web does.
        val cap = question(questionKey)?.maxBytes?.takeIf { it > 0 }?.let { minOf(it, MediaSaver.MAX_ATTACHMENT_BYTES) }
          ?: MediaSaver.MAX_ATTACHMENT_BYTES
        val ext = MediaSaver.safeExtension(name, "bin")
        val input = app.contentResolver.openInputStream(uri) ?: error("The file could not be opened.")
        val row = input.use {
          MediaSaver(app.blobStore).copyFrom(photoTarget(questionKey), feature.account, it, ext, mime, name ?: "file.$ext", cap)
        }
        app.photoResults.add(questionKey, row.id)
      } catch (e: FileTooLargeException) {
        val limit = e.limitBytes
        val text = if (limit >= 1024 * 1024) "${(limit / (1024 * 1024))} MB" else "${(limit + 1023) / 1024} KB"
        _state.update { it.copy(message = app.getString(org.gratisgis.field.feature.forms.R.string.form_file_too_large, text)) }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /** The question as the form declares it, for the caps a recorder or picker honours. */
  override fun question(id: String) = _state.value.model?.find(id.substringAfterLast('.').substringBefore('['))

  /** What the voice recorder needs: the signed-in account, the store, the result holder and a scope that outlives it. */
  fun account() = loaded?.account
  val blobStore get() = app.blobStore
  val photoResults get() = app.photoResults
  val saveScope get() = viewModelScope

  /** What the camera needs to take a photo for [questionKey] of this feature. */
  fun photoTarget(questionKey: String) = PhotoTarget(
    collectionId = ref.collectionId,
    dataLayerId = ref.dataLayerId,
    layerKey = ref.layerKey,
    globalId = ref.globalId,
    questionKey = questionKey,
    maxPhotos = photoRoom(questionKey),
    entryKeys = if (questionKey.contains('[')) org.gratisgis.field.ui.formcapture.LateClips.entryKeysOn(_state.value.snapshot.entryIds, questionKey) else emptyMap(),
    entryLineage = _state.value.snapshot.entryLineage.ifEmpty { null },
  )

  /** Where a recording goes if it finishes after this form has closed (see [org.gratisgis.field.ui.formcapture.LateClips]). */
  val lateClips: org.gratisgis.field.ui.formcapture.LateClips by lazy { org.gratisgis.field.ui.formcapture.LateClips(app) }

  /** How many more photos question [questionKey] takes (its cap less what the record already has), or null for no cap. */
  private fun photoRoom(questionKey: String): Int? {
    // An audio or file question has a cap only when its author set one; a photo question defaults to one.
    val cap = _state.value.model?.let { it.photoCap(questionKey) ?: it.fileCap(questionKey) } ?: return null
    // What the record already holds counts against the cap: at the question for a top-level one, in the answer for an entry's.
    val stored = if (questionKey.contains('[')) storedAt(questionKey).size else existingPhotos[questionKey].orEmpty().size
    return (cap - stored).coerceAtLeast(0)
  }

  /** A stored file is named by its descriptor; one without a name still reads as a file. */
  private fun storedName(descriptor: JsonElement): String =
    ((descriptor as? JsonObject)?.get("name") as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
      ?: app.getString(org.gratisgis.field.feature.forms.R.string.form_stored_unnamed)

  private fun publishStored() {
    // A signature drawn again replaces the old one, so the old one is no longer listed.
    val held = app.photoResults.photos.value
    val shown = existingPhotos
      .mapValues { (q, list) -> if (replaces(q) && held[q].orEmpty().isNotEmpty()) emptyList() else list.map(::storedName) }
      .filterValues { it.isNotEmpty() }
    // The files an entry already holds are named from its answer.
    val s = session
    val inEntries = s?.blobSlots(_state.value.snapshot.response).orEmpty().filter { it.path.contains('[') }.mapNotNull { slot ->
      val list = if (slot.question.kind == org.gratisgis.field.feature.forms.model.QuestionKind.SIGNATURE &&
        app.photoResults.photos.value[slot.path].orEmpty().isNotEmpty()) emptyList() else storedAt(slot.path).map(::storedName)
      if (list.isEmpty()) null else slot.path to list
    }.toMap()
    _state.update { it.copy(storedFiles = shown + inEntries) }
  }

  /** Take a file the record already holds off it when the edit is saved. */
  fun removeStored(questionKey: String, index: Int) {
    if (questionKey.contains('[')) {
      // A file an entry holds: it leaves the entry's answer; the files added now stay.
      val kept = storedAt(questionKey).filterIndexed { i, _ -> i != index }
      touched = true
      val added = app.photoResults.photos.value[questionKey].orEmpty()
      viewModelScope.launch {
        setAnswer(questionKey, JsonArray(kept + added.map { JsonPrimitive(it) }), null)
        publishStored()
      }
      return
    }
    val old = existingPhotos[questionKey] ?: return
    if (index !in old.indices) return
    touched = true
    existingPhotos = existingPhotos + (questionKey to old.filterIndexed { i, _ -> i != index })
    publishStored()
    // The answer is the descriptors that stay, then the files added now.
    val added = app.photoResults.photos.value[questionKey].orEmpty()
    viewModelScope.launch { setAnswer(questionKey, JsonArray(existingPhotos[questionKey].orEmpty() + added.map { JsonPrimitive(it) }), null) }
  }

  /** A signature question holds one drawing: a new one replaces what the record had. */
  private fun replaces(questionKey: String) = _state.value.model?.find(questionKey)?.kind == org.gratisgis.field.feature.forms.model.QuestionKind.SIGNATURE

  /** A blob question's answer is what the record already has, then the files added now (a new signature replaces the old). */
  private suspend fun applyPhotos(s: FormSession, held: Map<String, List<String>>) {
    if (closed) return
    for (q in s.blobIds) {
      val want = held[q].orEmpty()
      val have = AnswerCodec.toBlobIds(_state.value.snapshot.response[q])
      if (want != have) {
        // A new signature replaces the one the record held (the web shows only the first), so the old one is not kept.
        val old = if (replaces(q) && want.isNotEmpty()) emptyList() else existingPhotos[q].orEmpty()
        setAnswer(q, JsonArray(old + want.map { JsonPrimitive(it) }), null)
      }
    }
    // An entry's files are held under the path of their answer. The answer is what the entry already holds as the
    // person has left it, then the files added now (a new signature replaces the stored one).
    val slots = s.blobSlots(_state.value.snapshot.response).filter { it.path.contains('[') }.map { it.path }.toSet()
    for ((path, want) in held) {
      if (path !in slots) continue
      val have = AnswerCodec.toBlobIds(ResponsePath.get(_state.value.snapshot.response, path))
      if (want == have) continue
      val kind = s.blobSlots(_state.value.snapshot.response).firstOrNull { it.path == path }?.question?.kind
      val old = if (kind == org.gratisgis.field.feature.forms.model.QuestionKind.SIGNATURE && want.isNotEmpty()) emptyList() else storedAt(path)
      setAnswer(path, JsonArray(old + want.map { JsonPrimitive(it) }), null)
    }
  }

  /** The form's own remove button: the photo goes from the answer and from the device. */
  fun removePhoto(questionKey: String, blobId: String) {
    touched = true
    app.photoResults.remove(questionKey, blobId)
    // Not while the drain is sending it.
    viewModelScope.launch {
      val acct = loaded?.account
      if (questionKey.contains('[') && acct != null) runCatching { app.blobStore.removeEntryFiles(acct, listOf(blobId)) }
      else runCatching { app.blobStore.deleteUnlessSending(blobId) }
    }
  }

  /** A repeating group's "Add an entry": the new entry gets its own id the files taken for it are keyed to. */
  fun addEntry(groupPath: String) {
    val s = session ?: return
    if (closed) return
    touched = true
    viewModelScope.launch {
      try {
        answerLock.withLock {
          if (closed) return@withLock
          _state.update { it.copy(snapshot = s.addEntry(it.snapshot, groupPath), message = null) }
          save()
        }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /**
   * Remove an entry. The files taken for it in this edit go with it, off the device; what the record already holds
   * for it leaves with the entry when the edit is saved.
   */
  fun removeEntry(groupPath: String, index: Int) {
    val s = session ?: return
    if (closed) return
    touched = true
    viewModelScope.launch {
      try {
        answerLock.withLock {
          if (closed) return@withLock
          val response = _state.value.snapshot.response
          val gone = s.entryBlobIds(response, groupPath, index)
          val slotPaths = s.blobSlots(response).filter { it.path.contains('[') }.map { it.path }
          val next = s.removeEntry(_state.value.snapshot, groupPath, index)
          // The new entries and the files held for their answers change together: a recording that ends meanwhile is
          // resolved against one or the other whole, never between them.
          app.photoResults.locked {
            _state.update { it.copy(snapshot = next, message = null) }
            // The later entries move up: what is held for their answers moves with them.
            val held = slotPaths.associateWith { app.photoResults.photos.value[it].orEmpty() }
            slotPaths.forEach { app.photoResults.clear(it) }
            for ((path, ids) in held) EntryPaths.afterRemoval(path, groupPath, index)?.let { app.photoResults.set(it, ids) }
          }
          // A file taken off the phone with its entry; one a drain is sending is marked removed for the sweep.
          loaded?.account?.let { acct -> runCatching { app.blobStore.removeEntryFiles(acct, gone) } }
          publishStored()
          save()
        }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /** Leave without saving: the photos taken for this edit go. */
  fun leave(onDone: () -> Unit) {
    // A submit under way ends the screen itself; a leave beside it would write the draft while the record is sent.
    if (submitting) return
    viewModelScope.launch {
      waitForShots()
      closed = true
      persist(null)
      photoWatch?.cancel()
      blobWatch?.cancel()
      // The person chose to throw away the edit held for a record the portal deleted: now it and its files go.
      deletedDraft?.let { (account, key) ->
        runCatching {
          EditDrafts.keep(app.db, key, null)
          EditDrafts.settle()
          app.blobStore.deleteHeldFormPhotos(account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
          app.blobStore.deleteHeldAttachments(account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
        }
      }
      val feature = loaded
      // An unreadable kept edit reaches here only after Back asked and the person confirmed: it goes with its files.
      unreadableKey?.let { key ->
        runCatching {
          EditDrafts.keep(app.db, key, null)
          EditDrafts.settle()
        }
      }
      // Only an edit that opened may throw its held files away: leaving while it is still loading keeps the kept edit
      // (see persist), and its photos and attachments are what that edit names.
      if (feature != null && opened) {
        runCatching {
          app.blobStore.deleteHeldFormPhotos(feature.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
          app.blobStore.deleteHeldAttachments(feature.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
        }
      }
      clearHolder()
      onDone()
    }
  }

  /** The descriptors a record holds for a photo question: a list, or that list as JSON text. */
  private fun photoList(value: JsonElement?): List<JsonElement> {
    if (value is JsonArray) return value.toList()
    val text = (value as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content ?: return emptyList()
    return runCatching { kotlinx.serialization.json.Json.parseToJsonElement(text) as? JsonArray }.getOrNull()?.toList().orEmpty()
  }

  fun submit(onDone: () -> Unit) {
    val s = session ?: return
    val feature = loaded ?: return
    if (submitting) return
    submitting = true
    viewModelScope.launch {
      _state.update { it.copy(busy = true, message = null) }
      try {
        waitForShots()
        when (val out = s.submit(answerLock.withLock { _state.value.snapshot })) {
          is SubmitOutcome.Invalid -> {
            _state.update { it.copy(snapshot = out.snapshot) }
            healAfterRefusal()
          }
          is SubmitOutcome.Valid -> {
            // A file still on the phone is named in its entry's answer by a placeholder, so a new file changes the
            // answer and the whole group goes; opening and saving with no change leaves the answer as it was.
            val changed = EditDiff.changed(
              original,
              out.properties,
              isAnswer = EditDiff.nullable({ s.model.find(it) != null }, statesAtOpen),
              isFiles = { it in s.blobIds },
            )
            val addedAttachments = _state.value.attachments.isNotEmpty()
            // A question the person took files off: what stays is sent, even when nothing was added.
            val trimmed = s.blobIds.filter { photoList(original[it]).size != existingPhotos[it].orEmpty().size }
            if (changed.isEmpty() && newFiles(out.blobs).isEmpty() && trimmed.isEmpty() && !addedAttachments) {
              _state.update { it.copy(message = app.getString(R.string.edit_no_changes)) }
              return@launch
            }
            // The photos may be sent now, in the same write that queues the update:
            // before it, never after, or a drain between the two would send the
            // update without them; and not apart from it, or a failed queue write
            // would leave the photos going up for a save that showed an error.
            val release: suspend () -> Unit = {
              // With a kept edit that could not be read, files of the record held for it are not this edit's and stay held:
              // only the files taken on this screen go, by their ids, never by reading the broken row.
              if (!draftUnreadable) {
                app.blobStore.release(feature.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
              } else {
                val taken = app.photoResults.photos.value.values.flatten().toSet() + _state.value.attachments
                app.blobStore.releaseOnly(feature.account, ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId, taken)
              }
            }
            // Photos alone change no property: they go up as attachments, with no update to queue.
            // A question that gets new photos carries the descriptors the form opened with, so what the portal holds
            // is kept even when the record is not on this device (a live collection has no cached copy to merge
            // with). The PATCH's base observation id guards against a record that changed since.
            // A signature that is drawn again says so with an explicit empty list, so the drain does not fall back to
            // the cached copy of the record and send the old drawing ahead of the new one.
            val stored = newFiles(out.blobs).keys.mapNotNull { q ->
              if (replaces(q)) q to JsonArray(emptyList())
              else if (q in trimmed) q to JsonArray(existingPhotos[q].orEmpty())
              else existingPhotos[q].orEmpty().filterIsInstance<JsonObject>().takeIf { it.isNotEmpty() }?.let { q to JsonArray(it) }
            }
            val kept = trimmed.filter { it !in stored.map { p -> p.first } }.map { q -> q to JsonArray(existingPhotos[q].orEmpty()) }
            // The layer's calculation and check rules run on what the edit changed: a blocking check refuses the
            // save with its message, a rule's fill joins the update. The portal runs the same rules and decides.
            var ruled: Map<String, JsonElement> = changed
            if (changed.isNotEmpty()) {
              val merged = JsonObject(feature.properties + changed)
              val res = org.gratisgis.field.feature.sync.DeviceRuleRunnerHelper.run(
                app.db, app.portal, app.engine.await(), ref.collectionId, feature.layer, merged, "update", changed.keys,
              )
              if (res != null) {
                if (res.blocked.isNotEmpty()) {
                  _state.update { it.copy(message = res.blocked.joinToString(" ")) }
                  return@launch
                }
                // A check that only warns is shown once; the same record goes through on the next save.
                if (res.warnings.isNotEmpty() && warnedRecord != res.properties.toString()) {
                  warnedRecord = res.properties.toString()
                  _state.update { it.copy(message = res.warnings.joinToString(" ") + " " + app.getString(R.string.rules_warn_save_again)) }
                  return@launch
                }
                ruled = changed + res.properties.filter { (k, v) -> merged[k] != v }
              }
            }
            // The kept edit goes in the same write that queues the save, but only the row that is this screen's own.
            val keptKey = draftKey
            val keptTail = draftTail
            val dropKept: (suspend () -> Unit)? =
              if (keptKey != null && keptTail != null) ({ EditDrafts.placeGuarded(app.db, keptKey, keptTail, editId, null); Unit }) else null
            saving = true
            EditDrafts.settle()
            if (changed.isNotEmpty() || newFiles(out.blobs).isNotEmpty() || trimmed.isNotEmpty()) {
              // The kept edit is removed in the same write that queues the save, so closing the app between cannot bring it back.
              loader.queueUpdate(
                ref, feature, JsonObject(ruled + stored + kept), geometry = null, releasing = release,
                dropDraft = dropKept,
              )
            } else {
              release()
              // Photos alone queue no update, so note them for Recent by hand: a failed upload still shows there.
              if (addedAttachments) runCatching {
                org.gratisgis.field.feature.sync.SubmissionLog(app.db).photosAdded(
                  org.gratisgis.field.feature.sync.FeatureEdit(
                    collectionId = ref.collectionId, op = "update", dataLayerId = ref.dataLayerId, layerKey = ref.layerKey,
                    globalId = ref.globalId, geometry = null, properties = null, schemaHash = feature.layer.schemaHash,
                    ownerUserId = feature.account.userId, baseObservationId = feature.observationId, portal = feature.account.portal,
                  ),
                )
              }
            }
            closed = true
            sketchDrafts.clear()
            shapeWalker.stop()
            shapeDrafts.clear()
            persist(null)
            EditDrafts.settle()
            photoWatch?.cancel()
            blobWatch?.cancel()
            clearHolder()
            onDone()
          }
        }
      } catch (t: Throwable) {
        saving = false
        _state.update { it.copy(message = t.message ?: t.toString()) }
      } finally {
        submitting = false
        _state.update { it.copy(busy = false) }
      }
    }
  }

  override fun onCleared() {
    shapeWalker.stop()
    shapeDrafts.flush()
    openedKey?.let { EditDrafts.markClosed(it) }
    openedKey = null
    clearHolder()
    super.onCleared()
  }
}

/** How long a form waits for a shot still being saved before it submits or closes anyway. */
private const val PHOTO_WAIT_MS = 10_000L
