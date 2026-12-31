// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import org.gratisgis.field.ui.GpsRequirement
import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import android.net.Uri
import android.provider.OpenableColumns
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.DraftEntity
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.core.engine.CallResult
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.feature.forms.BlobFacts
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.feature.camera.FileTooLargeException
import org.gratisgis.field.feature.camera.LAYER_ATTACHMENTS_KEY
import org.gratisgis.field.feature.camera.GalleryPhotoImporter
import org.gratisgis.field.feature.camera.MediaSaver
import org.gratisgis.field.feature.camera.PhotoSaver
import org.gratisgis.field.feature.camera.UnreadablePhotoException
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.capture.FieldEnginePlacement
import org.gratisgis.field.ui.capture.FeatureStamps
import org.gratisgis.field.feature.forms.FieldEngineFormEngine
import org.gratisgis.field.feature.forms.FormPlacement
import org.gratisgis.field.feature.forms.FormSession
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.R as FormsR
import org.gratisgis.field.feature.forms.SubmitOutcome
import org.gratisgis.field.feature.forms.WebOnlyQuestions
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.camera.ClipResolver
import org.gratisgis.field.feature.forms.model.EntryIds
import org.gratisgis.field.feature.forms.model.EntryPaths
import org.gratisgis.field.feature.forms.model.FormModel
import org.gratisgis.field.feature.forms.model.ResponsePath
import org.gratisgis.field.feature.forms.model.SchemaDrift
import org.gratisgis.field.feature.forms.ui.BlobInfo
import org.gratisgis.field.feature.sync.FeatureEdit
import org.gratisgis.field.feature.sync.FeatureQueue
import org.gratisgis.field.feature.sync.RelatedLinks
import org.gratisgis.field.feature.sync.ParentCandidate
import org.gratisgis.field.feature.sync.ParentChoices
import org.gratisgis.field.feature.sync.DeviceRuleRunnerHelper
import org.gratisgis.field.feature.sync.ParentLinker
import org.gratisgis.field.feature.sync.RelatedParent
import org.gratisgis.field.feature.map.ClassPreset
import java.time.Instant
import java.util.UUID

data class FormCaptureState(
  val layerLabel: String,
  val draftId: String,
  val model: FormModel? = null,
  val snapshot: FormSnapshot = FormSnapshot(),
  val busy: Boolean = false,
  val message: String? = null,
  /** The form needs a newer engine than this build carries: nothing
   *  can be filled in, and [message] says to update. */
  val drainOnly: Boolean = false,
  /** The layer's schema changed since this record was started (screen `1g`). */
  val driftWarning: Boolean = false,
  /** What the device holds for each captured file the form shows, by blob id. */
  val blobs: Map<String, BlobInfo> = emptyMap(),
  /** Blob ids of the layer's own photos for this record (not tied to a question). */
  val attachments: List<String> = emptyList(),
  /** False when the layer's schema turns attachments off: no photo may be added. */
  val canAttach: Boolean = true,
  /** A related record: the title of the feature it is added under, for the "For …" banner. */
  val parentTitle: String? = null,
  /** A placed record whose parent its location does not decide: the sheet asks which one. */
  val parentChoice: ParentChoiceAsk? = null,
  /** Leaving was asked for and the draft could not be written: the form stays open and the person is asked. */
  val leaveFailed: Boolean = false,
)

/** One parent question for the person: the rule's choice and what the parent is called ("Parks"), empty when unknown. */
data class ParentChoiceAsk(val choice: org.gratisgis.field.feature.sync.ParentChoice, val parentName: String)

/**
 * One form being filled in for one new record. Every decision about
 * the answers (visible, required, calculated, valid, pruned) is the
 * engine's, reached through [FormSession]; this class loads the form,
 * keeps the draft in Room after every change so a kill loses nothing,
 * and on submit queues the record through [FeatureQueue].
 */
class FormCaptureViewModel(
  application: Application,
  private val collectionId: String,
  /** The layer's bound form, or null to build one from the layer's fields, as the web does. */
  private val formId: String?,
  private val layer: LayerEntity,
  existingDraftId: String?,
  /** Where the record goes: what the person placed on the map. A resumed
   *  draft brings its own, which is kept in the draft after every change. */
  geometry: JsonElement?,
  /** The device fix the record was placed with; the engine stamps it into the layer's GPS columns when it applies. */
  gpsFix: GpsFix? = null,
  /** A related record added from its parent's details; a resumed draft brings its own. */
  parent: RelatedParent? = null,
  /** A code scanned to find an asset that was not there: a new record's first empty barcode question starts with it. */
  private val scannedCode: String? = null,
  /** A class tapped in the Collect list: the styling field's value the new record starts with. A resumed draft brings its own. */
  classPreset: ClassPreset? = null,
  /**
   * The form was opened from a saved draft, so [existingDraftId] names a row that must be there. A new record also comes
   * with an id that has no row yet, which is why the id alone cannot say. When the row is missing or is another
   * account's the form does not open as an empty new record: it says so and writes nothing.
   */
  private val resumeDraft: Boolean = false,
) : AndroidViewModel(application), ShapeHost {

  /** Drawings in progress: kept here so a rotation never loses them (see SketchDrafts). */
  val sketchDrafts = org.gratisgis.field.feature.forms.ui.SketchDrafts()

  /** Paths and areas being drawn (see [ShapeDraftStore]). */
  override val shapeDrafts = ShapeDraftStore(viewModelScope) { viewModelScope.launch { persist() } }

  /** Walking a path or area: owned here, not by the map screen, so it goes on with the phone locked or another app open. */
  override val shapeWalker = org.gratisgis.field.feature.capture.ShapeWalker(
    scope = viewModelScope,
    location = app.locationSource,
    keepAlive = walkKeepAlive(getApplication()),
    requiredAccuracyM = { runCatching { gpsRequiredM(app.engine.await()) }.getOrNull() },
    policy = { walkPolicy(app) },
    owner = app.accountScope()?.userId,
    onStarted = { viewModelScope.launch { persist() } },
    onPoints = { key, points -> shapeDrafts.hold(key, points) },
  )

  /** Where this form's drawings are saved, once its draft is known: a walk survives the app being killed. */
  private fun attachShapeDrafts(id: String) {
    val account = app.accountScope() ?: return
    val dir = java.io.File(app.filesDir, "shape-drafts")
    shapeDrafts.attach(ShapeDraftFile.forScope(dir, "new-$id") { "${account.userId}@${account.portal}" })
  }

  /** The finished path or area: it becomes the answer, and the kept points are let go. */
  override fun shapeDrawn(questionKey: String, answer: JsonElement?) {
    shapeDrafts.hold(questionKey, null)
    setAnswer(questionKey, answer, null)
  }

  /** The receiver's position for a path or area, with the requirement it fails (see [ShapeHere]). It is not the Location answer's fix. */
  override suspend fun here(): ShapeHere? {
    val fix = app.locationSource.state.value.fix ?: return null
    if (GpsBanners.isStale(fix, app.locationSource.nowElapsedMs())) return null
    return ShapeHere(fix.lat, fix.lon, fix.accuracyM, looseRequirement(fix))
  }

  private var classPreset: ClassPreset? = classPreset

  private var parent: RelatedParent? = parent

  /**
   * A record on a point layer opened from the start screen has no map to be placed on: the form's own location
   * question places it (it is added when the form has none), and its answer becomes the geometry.
   */
  private var placeByForm: Boolean = geometry == null && parent == null && FormPlacement.isPointLayer(layer.geometryType)
  private var locationQuestionId: String? = null

  // An empty object stands for "the draft holds it": a large shape is not carried in saved state (see PendingPlacement).
  private var geometry: JsonElement? = geometry?.takeIf { !(it is JsonObject && it.isEmpty()) }
  private var gpsFix: GpsFix? = gpsFix

  private val _placed = MutableStateFlow(this.geometry)

  /** Where the record is now, for the map to draw and the Location bar to say. Changes when it is moved or a draft loads. */
  val placed: StateFlow<JsonElement?> get() = _placed

  private var before: Pair<JsonElement?, GpsFix?>? = null
  private val _canUndoPlace = MutableStateFlow(false)

  /** True after a move (Update Point, Use my location) that [undoPlace] can still take back. */
  val canUndoPlace: StateFlow<Boolean> get() = _canUndoPlace

  /** Put the record somewhere else (Update Point, Use my location). The draft keeps the new place. */
  fun placeAt(newGeometry: JsonElement, fix: GpsFix?) {
    before = geometry to gpsFix
    _canUndoPlace.value = true
    move(newGeometry, fix)
  }

  private val _accuracyWarning = MutableStateFlow<org.gratisgis.field.feature.capture.AccuracyWarning?>(null)

  /** Set while "Use my location" waits on a fix looser than the requirement: wait, or capture anyway. */
  val accuracyWarning: StateFlow<org.gratisgis.field.feature.capture.AccuracyWarning?> get() = _accuracyWarning

  private var warnedGeometry: JsonElement? = null

  /**
   * "Use my location": moves the record to the fix, unless the fix is looser than the accuracy
   * requirement, in which case [accuracyWarning] is set first and nothing moves until the person decides.
   */
  fun useMyLocation(newGeometry: JsonElement, fix: GpsFix) {
    viewModelScope.launch {
      val required = looseRequirement(fix)
      if (required != null) {
        warnedGeometry = newGeometry
        _accuracyWarning.value = org.gratisgis.field.feature.capture.AccuracyWarning(fix, required)
      } else {
        placeAt(newGeometry, fix)
      }
    }
  }

  /** The requirement in metres when [fix] is looser than it, else null (also null when the rule cannot be read). */
  private suspend fun looseRequirement(fix: GpsFix): Double? {
    val verdict = runCatching {
      val collectionM = GpsRequirement.requiredM(app.db.collections().get(collectionId)?.dataJson)
      FieldEnginePlacement { app.engine.await() }.judge(fix.accuracyM, collectionM, app.settings.gpsRequiredM)
    }.getOrNull()
    val required = verdict?.requiredM
    return if (verdict != null && verdict.flag && required != null) required else null
  }

  /** The newest answer given to the Location question, set the moment it is typed (the snapshot follows a beat later). */
  private var latestLocationAnswer: JsonElement? = null

  /** The receiver fix last handed to the form's Location question by "Use my location". */
  private var receiverFix: GpsFix? = null

  /**
   * The Location question was answered (placed by the form only). An answer that is exactly the receiver's last fix
   * was taken with "Use my location": the fix rides with the record so its accuracy is stored and flagged, and a fix
   * looser than the requirement asks first. Typed coordinates carry no fix: the point counts as hand-placed.
   */
  private fun locationAnswered(value: JsonElement?) {
    val fix = receiverFix
    if (fix == null || !FormPlacement.matches(value, fix.lat, fix.lon)) {
      gpsFix = null
      return
    }
    viewModelScope.launch {
      val required = looseRequirement(fix)
      // The person may have typed over the fix while it was judged: a late verdict must not put it back.
      if (!FormPlacement.matches(latestLocationAnswer, fix.lat, fix.lon)) return@launch
      if (required != null) {
        gpsFix = null
        _accuracyWarning.value = org.gratisgis.field.feature.capture.AccuracyWarning(fix, required)
      } else {
        gpsFix = fix
        runCatching { persist() }
      }
    }
  }

  /** Take the loose fix anyway; the record is flagged for review when it is submitted. */
  fun captureAnyway() {
    val w = _accuracyWarning.value ?: return
    val g = warnedGeometry
    _accuracyWarning.value = null
    warnedGeometry = null
    if (g != null) placeAt(g, w.fix)
    else if (placeByForm) {
      gpsFix = w.fix
      viewModelScope.launch { runCatching { persist() } }
    }
  }

  /** Keep the record where it is and wait for a better fix. */
  fun waitForBetterFix() {
    val waiting = _accuracyWarning.value != null && warnedGeometry == null
    _accuracyWarning.value = null
    warnedGeometry = null
    // A loose fix the form's Location question took is taken back out of the answer.
    val qid = locationQuestionId
    if (waiting && placeByForm && qid != null) {
      receiverFix = null
      setAnswer(qid, null, null)
    }
  }

  /** Take back the last move, so one mis-tap does not lose the place the record was. */
  fun undoPlace() {
    val (g, f) = before ?: return
    before = null
    _canUndoPlace.value = false
    if (g != null) move(g, f)
  }

  private fun move(newGeometry: JsonElement, fix: GpsFix?) {
    geometry = newGeometry
    gpsFix = fix
    _placed.value = newGeometry
    viewModelScope.launch { runCatching { persist() } }
  }

  private val app get() = getApplication<Application>() as FieldApplication
  private val json = Json { ignoreUnknownKeys = true }
  private val scope = app.accountScope()

  private val _state = MutableStateFlow(
    FormCaptureState(
      layerLabel = layer.label,
      draftId = existingDraftId ?: UUID.randomUUID().toString(),
      canAttach = layer.attachmentsEnabled,
      parentTitle = parent?.title,
    ),
  )
  val state: StateFlow<FormCaptureState> = _state

  private var session: FormSession? = null
  private var submitted = false
  /**
   * Set when the form is left. A left form can outlive its screen (the
   * view model store is the activity's), so from then on it must not
   * listen to the shared photo holder or write its draft: another form
   * is using both. Resuming the draft opens a new view model.
   */
  @Volatile private var closed = false
  /** The layer schema hash the record was started against; null for a draft saved before it was kept. */
  private var capturedHash: String? = layer.schemaHash
  private var blobWatch: kotlinx.coroutines.Job? = null
  private var photoWatch: kotlinx.coroutines.Job? = null
  private val persistLock = Mutex()
  /** Answers are applied one at a time, each on the result of the last. */
  private val answerLock = Mutex()

  init {
    viewModelScope.launch { load(existingDraftId) }
  }

  /**
   * True from the moment a load starts until it ends, whether it worked or not. While it is true and the session is not
   * yet set, the form has no answers in it (the saved draft is still being read), so nothing may be written to the draft.
   */
  @Volatile private var opening = false
  /** Answers given while the draft was still being opened, applied in order once it is open. */
  private val lateAnswers = java.util.concurrent.ConcurrentLinkedQueue<Triple<String, JsonElement?, String?>>()
  /** Something asked for a save while the draft was still being opened; it is made once the draft's answers are in. */
  @Volatile private var persistWanted = false
  /** The form was opened on a draft's saved answers (see [load]). */
  @Volatile private var openedFromRow = false
  /** This form has written its draft at least once. */
  @Volatile private var wroteOnce = false

  private suspend fun load(existingDraftId: String?) {
    _state.update { it.copy(busy = true, message = null) }
    opening = true
    // Completed true once the saved answers are in the form; false if the load ends any other way.
    val opened = kotlinx.coroutines.CompletableDeferred<Boolean>()
    try {
      val account = scope ?: error("Signed out. Sign in to fill in this form.")
      val rawSchema: JsonObject
      val requiredVersion: Int?
      if (formId != null) {
        val form = app.db.forms().get(formId)
          ?: error("Form $formId not cached. Download the collection offline first.")
        rawSchema = json.parseToJsonElement(form.schemaJson).jsonObject
        requiredVersion = form.requiredEngineVersion
      } else {
        rawSchema = generatedSchema()
        requiredVersion = null
      }
      val engine = app.engine.await()
      // A select question's choices come from its pick list: put them in
      // before the engine or the renderer sees the form.
      // A related record is for its parent and takes no place of its own (a resumed one says so in its draft).
      if (placeByForm) {
        val early = (app.db.drafts().get(_state.value.draftId) ?: existingDraftId?.let { app.db.drafts().get(it) })?.takeIf(account::ownsDraft)
        val earlyAnswers = early?.let { runCatching { json.parseToJsonElement(it.responseJson).jsonObject }.getOrNull() }
        if (earlyAnswers != null && RelatedParent.read(earlyAnswers) != null) placeByForm = false
      }
      val resolved = resolvePickLists(rawSchema)
      val schema = if (placeByForm) {
        FormPlacement.withLocationQuestion(resolved, getApplication<Application>().getString(org.gratisgis.field.feature.forms.R.string.form_location_question))
          .also { locationQuestionId = FormPlacement.questionId(it) }
      } else resolved
      val tooNew = engineGate(requiredVersion, schema)
      if (tooNew != null) {
        _state.update { it.copy(drainOnly = true, message = tooNew) }
        return
      }
      val s = FormSession(schema, FieldEngineFormEngine(engine), keepGeometryQuestion = placeByForm)
      // The session is set only once the saved answers are in the form (below): until then there is nothing to save, and a
      // save would write the empty form over the draft that is being opened.
      FormLoadHooks.beforeDraftRead?.invoke()
      // The rules' pick lists may take a moment on weak signal: the form does not wait for them.
      viewModelScope.launch {
        liveFill = org.gratisgis.field.feature.sync.LiveFill.create(app.db, app.portal, engine, collectionId, layer)
        // A pick made while the lists were loading fills now, once the draft's answers are in the form: on the empty form
        // it would be written over them.
        if (liveFill != null && opened.await()) {
          try {
            answerLock.withLock {
              if (closed) return@withLock
              val next = applyLive(s, _state.value.snapshot)
              if (next !== _state.value.snapshot) {
                _state.update { it.copy(snapshot = next) }
                persist()
              }
            }
          } catch (e: kotlin.coroutines.cancellation.CancellationException) {
            throw e
          } catch (e: Exception) {
            // Typing is never blocked by this.
          }
        }
      }
      // A form with its own photo question is where photos go: a second "Photos" section would only confuse.
      if (s.photoIds.isNotEmpty()) _state.update { it.copy(canAttach = false) }
      // A form that was just closed on this draft may still be writing it: wait for that write, then read what it left.
      // If it is not done in time the form does not open: reading the row now would give older answers, and the late write
      // and this form's next one would write over each other.
      val settled = TearDownWrites.settleDraft(_state.value.draftId, FormLoadHooks.settleTimeoutMs) &&
        (existingDraftId?.let { TearDownWrites.settleDraft(it, FormLoadHooks.settleTimeoutMs) } ?: true)
      if (!settled) error("This draft is still being saved. Try again in a moment. Nothing was changed.")
      // Resume only the draft that was asked for, and only the account's own.
      val draftId = _state.value.draftId
      val found = app.db.drafts().get(draftId) ?: existingDraftId?.let { app.db.drafts().get(it) }
      FormLoadHooks.afterDraftRead?.invoke()
      val draft = found?.takeIf(account::ownsDraft)
      // Opened from a draft that cannot be used: never an empty new record in its place. Nothing is written (there is no
      // session), and the row, if there is one, stays exactly as it is.
      if (resumeDraft && found == null) {
        error("This draft is no longer on the phone, so there is nothing to continue. Nothing was changed.")
      }
      if (resumeDraft && draft == null) {
        error("This draft belongs to another account. Sign in as that account to continue it. Nothing was changed.")
      }
      openedFromRow = draft != null
      if (found != null && draft == null) {
        _state.update { it.copy(draftId = UUID.randomUUID().toString()) }
      }
      // The same draft is open on one screen only: two forms on it would each write the whole of it, and the last write
      // would win.
      if (!OpenDrafts.claim(_state.value.draftId, this)) {
        error("This draft is already open on another screen. Close that one first. Nothing was changed.")
      }
      // A resumed draft is put back where it was placed.
      if (draft != null) {
        draft.geometryJson?.let { g -> geometry = runCatching { json.parseToJsonElement(g) }.getOrNull(); _placed.value = geometry }
        draft.gpsFixJson?.let { f ->
          gpsFix = runCatching { GpsFix.fromEngineJson(json.parseToJsonElement(f).jsonObject) }.getOrNull()
        }
      }
      val saved = draft?.let { json.parseToJsonElement(it.responseJson).jsonObject } ?: JsonObject(emptyMap())
      // The hash the draft was started against rides in its saved answers
      // (see SchemaDrift); the engine never sees it. A draft from before
      // it was kept cannot be compared, so it is not warned about.
      if (draft != null) capturedHash = SchemaDrift.capturedHash(saved)
      // A related record's draft keeps the parent it was started under.
      if (draft != null) RelatedParent.read(saved)?.let { parent = it }
      if (draft != null) ClassPreset.read(saved)?.let { classPreset = it }
      val drifted = draft != null && SchemaDrift.drifted(capturedHash, layer.schemaHash)
      // A new related record starts with its key filled in, so a form that still asks for the key column
      // shows the parent's and does not hold the record up as unanswered.
      // The ids of the entries ride beside the answers too (EntryIds); a draft from before they were kept has none, and
      // gets them as it opens, in the order its entries are in.
      val savedEntryIds = EntryIds.read(saved)
      val savedLineage = EntryIds.readLineage(saved)
      val start = EntryIds.strip(ClassPreset.strip(RelatedParent.strip(SchemaDrift.strip(saved)))).let { answers ->
        val p = parent
        val link = if (draft == null && p != null) {
          RelatedLinks.parentLinkOf(RelatedLinks.load(app.db, collectionId), layer.dataLayerId, layer.layerKey)
        } else null
        if (p != null && link != null && s.model.find(link.fkColumn) != null) p.applyTo(answers, link) else answers
      }.let { answers ->
        val code = scannedCode
        val target = if (draft == null) firstBarcodeId(s.model.questions) else null
        if (code != null && target != null && answers[target] == null) JsonObject(answers + (target to JsonPrimitive(code))) else answers
      }.let { answers ->
        // The class tapped in the Collect list starts the styling field. It is an ordinary answer: editable when the
        // question is, and a field that is hidden now may show later, so it is seeded wherever the form has the question.
        val c = classPreset
        val q = c?.let { s.model.find(it.field) }
        if (draft == null && c != null && q != null && answers[c.field] == null) JsonObject(answers + (c.field to c.typed(presetKind(q)))) else answers
      }
      val snap = s.open(start, savedEntryIds, savedLineage)
      _state.update {
        it.copy(draftId = draft?.id ?: it.draftId, model = s.model, snapshot = snap, driftWarning = drifted, parentTitle = parent?.title)
      }
      attachShapeDrafts(_state.value.draftId)
      // The answers are in: from here the form may save. What asked for a save while the draft was being read (a late
      // location fix, a walk that began, a shape's points) is saved now, on top of the answers, not lost.
      session = s
      opened.complete(true)
      // An answer given while the draft was being read goes in now, on top of what the draft held.
      while (true) {
        val late = lateAnswers.poll() ?: break
        setAnswer(late.first, late.second, late.third)
      }
      if (persistWanted) {
        persistWanted = false
        runCatching { persist() }
      }
      // A placed shape is the work, so it is kept the moment the form opens, not at the first answer:
      // the app being killed before then must not lose a line or polygon that took a long walk.
      if (draft == null && geometry != null) runCatching { persist() }
      // The camera's result holder is the one place a photo question's
      // blob ids live while the form is open: seed it from the restored
      // draft, then follow it (a photo taken or deleted in the camera
      // changes the answer here).
      // Closed while it was opening (Back, or Discard): nothing more is opened for a form that is gone.
      if (closed) return
      for (q in s.blobIds) {
        // Always set, even when empty: a previous form's files must not carry over.
        app.photoResults.set(q, AnswerCodec.toBlobIds(snap.response[q]))
      }
      // The files of a repeating group's entries, each under its answer's path.
      for (slot in s.blobSlots(snap.response).filter { it.path.contains('[') }) {
        app.photoResults.set(slot.path, AnswerCodec.toBlobIds(ResponsePath.get(snap.response, slot.path)))
      }
      // The layer's own photos: held rows with no question, kept across a resumed draft.
      val heldAttachments = if (layer.attachmentsEnabled || draft != null) {
        app.db.blobs().forFeature(collectionId, layer.dataLayerId, layer.layerKey, _state.value.draftId)
          .filter { it.fieldKey == null && it.state == BlobStates.HELD }
          .map { it.id }
      } else emptyList()
      app.photoResults.set(LAYER_ATTACHMENTS_KEY, heldAttachments)
      // From now this record's form is the one photos are added to.
      openedRecord = org.gratisgis.field.feature.camera.PhotoTarget.recordKey(collectionId, layer.dataLayerId, layer.layerKey, _state.value.draftId)
        .also {
          // A recording that ends while this form is open finds its entry by id, wherever the entry is by then. The resolver
          // is given with the opening, so the form is never open without it.
          app.photoResults.openRecord(it, ClipResolver { t -> LateClips.resolveOpen(_state.value.snapshot, t) })
          // Which opening of the record this is, for a delayed save or close after the screen is gone.
          openedGeneration = app.photoResults.generation(it)
        }
      _state.update { it.copy(attachments = heldAttachments) }
      photoWatch = viewModelScope.launch {
        app.photoResults.photos.collect {
          if (closed) return@collect
          val mine = it[LAYER_ATTACHMENTS_KEY].orEmpty()
          if (mine != _state.value.attachments) {
            _state.update { st -> st.copy(attachments = mine) }
            // The draft is what leads back to these held photos, so it follows the list.
            runCatching { persist() }
          }
          applyPhotos(s, it)
        }
      }
      watchBlobs(s)
    } catch (t: Throwable) {
      // A draft that could not be opened is left exactly as it is: nothing was written, and with no session nothing will
      // be (the form is not shown, only this message).
      _state.update { it.copy(message = t.message ?: t.toString()) }
    } finally {
      opening = false
      opened.complete(false)
      _state.update { it.copy(busy = false) }
    }
  }

  /** Fill each pick list question's choices from the lists downloaded with the collection. */
  private suspend fun resolvePickLists(schema: JsonObject): JsonObject = PickListSchemas.resolve(app, schema)

  /**
   * The engine refused the form and a required choice question is among the questions waiting only for a pick list the
   * phone lacks. Ask for those lists: if they all arrived the form is rebuilt with its choices (the answers so far kept,
   * as a draft), and the person answers as usual. If not, the record is kept as a draft and the person is told so, in
   * plain words, next to the engine's own messages. Returns the message to show, or null when the form was reloaded or
   * nothing waits for a list.
   */
  private suspend fun healAfterRefusal(): Pair<Boolean, String?> {
    val model = _state.value.model ?: return false to null
    val ids = WebOnlyQuestions.listsWaitedFor(WebOnlyQuestions.of(model, _state.value.snapshot))
    if (ids.isEmpty()) return false to null
    PickListSchemas.heal(app, ids)
    persist()
    if (PickListSchemas.allHeld(app, ids)) {
      photoWatch?.cancel()
      blobWatch?.cancel()
      load(_state.value.draftId)
      return true to null
    }
    return false to getApplication<Application>().getString(org.gratisgis.field.feature.forms.R.string.form_saved_draft_list)
  }

  /** Keep [FormCaptureState.blobs] in step with the files the answers name. */
  @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
  private fun watchBlobs(s: FormSession) {
    blobWatch = viewModelScope.launch {
      _state
        .map { st ->
          (s.blobSlots(st.snapshot.response).flatMap { AnswerCodec.toBlobIds(ResponsePath.get(st.snapshot.response, it.path)) } + st.attachments)
            .distinct().sorted()
        }
        .distinctUntilChanged()
        .flatMapLatest { ids -> app.blobStore.observe(ids) }
        .collect { rows ->
          s.blobFacts = rows.associate { it.id to BlobFacts(it.fileName, it.mimeType, it.sizeBytes) }
          _state.update { st ->
            st.copy(blobs = rows.associate { it.id to BlobInfo(it.fileName, it.mimeType, it.sizeBytes, it.filePath) })
          }
        }
    }
  }

  /**
   * A form stamped with, or needing, a newer engine than this build
   * carries is not evaluated. The server stamps `requiredEngineVersion`
   * on save; the engine's own `form.requirement` covers forms saved
   * before the stamp and anything this build does not recognise.
   * Returns the message to show, or null when the form can be filled.
   */
  private suspend fun engineGate(requiredVersion: Int?, schema: JsonObject): String? {
    val engine = app.engine.await()
    val walked = when (val r = engine.call("form.requirement", buildJsonObject { put("form", schema) })) {
      is CallResult.Ok -> (r.result as? JsonObject)?.get("version")?.jsonPrimitive?.intOrNull
      is CallResult.Error -> null
    } ?: Int.MAX_VALUE
    val needed = maxOf(requiredVersion ?: 0, walked)
    val have = engine.info.engineVersion
    return if (needed > have) {
      getApplication<Application>().getString(FormsR.string.form_needs_update, needed, have)
    } else {
      null
    }
  }

  /** The same form the web builds for a layer with none bound: the engine derives it from the layer's fields. */
  private suspend fun generatedSchema(): JsonObject {
    val r = app.engine.await().call(
      "form.fromLayer",
      buildJsonObject {
        put(
          "layer",
          buildJsonObject {
            put("key", layer.layerKey)
            put("label", layer.label)
            put("fields", json.parseToJsonElement(layer.fieldsJson))
          },
        )
        put(
          "options",
          buildJsonObject {
            put("dataLayerId", layer.dataLayerId)
            put("formId", layer.layerKey)
          },
        )
      },
    )
    return when (r) {
      is CallResult.Ok -> r.result.jsonObject
      is CallResult.Error -> error("${r.code}: ${r.message}")
    }
  }

  /** The record a warn check last stopped the save on: saving that same record again goes through. */
  private var warnedRecord: String? = null

  /** Set up in the background once the form is open: the lists a new record's calculation rules read. */
  @Volatile private var liveFill: org.gratisgis.field.feature.sync.LiveFill? = null

  /**
   * A calculation rule's value shows as the person picks. It goes in through the session like an answer, so a form
   * calculation on the same field still wins, as on the web. An error here never blocks typing.
   */
  private suspend fun applyLive(s: FormSession, snap: FormSnapshot): FormSnapshot {
    val live = liveFill ?: return snap
    var next = snap
    try {
      for ((k, v) in live.changes(next.response)) next = s.set(next, k, v, null)
    } catch (e: kotlin.coroutines.cancellation.CancellationException) {
      throw e
    } catch (e: Exception) {
      liveFill = null
      return snap
    }
    return next
  }

  fun setAnswer(id: String, value: JsonElement?, raw: String?) {
    val s = session
    if (s == null) {
      // The draft is still being opened: keep the answer and apply it once the saved ones are in, not before (it would be
      // written over them) and not never.
      if (opening && !closed) lateAnswers.add(Triple(id, value, raw))
      return
    }
    if (closed) return
    if (placeByForm && id == locationQuestionId) {
      latestLocationAnswer = value
      locationAnswered(value)
    }
    viewModelScope.launch {
      try {
        answerLock.withLock {
          if (closed) return@withLock
          val next = applyLive(s, s.set(_state.value.snapshot, id, value, raw))
          _state.update { it.copy(snapshot = next, message = null) }
          persist()
        }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /** What the camera needs to take a photo for [questionKey] of this record. */
  fun photoTarget(questionKey: String) = PhotoTarget(
    collectionId = collectionId,
    dataLayerId = layer.dataLayerId,
    layerKey = layer.layerKey,
    globalId = _state.value.draftId,
    questionKey = questionKey,
    maxPhotos = _state.value.model?.let { it.photoCap(questionKey) ?: it.fileCap(questionKey) },
    entryKeys = if (questionKey.contains('[')) LateClips.entryKeysOn(_state.value.snapshot.entryIds, questionKey) else emptyMap(),
    entryLineage = _state.value.snapshot.entryLineage.ifEmpty { null },
  )

  /** Where a recording goes if it finishes after this form has closed (see [LateClips]). */
  val lateClips: LateClips by lazy { LateClips(app) }

  /** Make each photo question's answer the holder's list for it. */
  private suspend fun applyPhotos(s: FormSession, held: Map<String, List<String>>) {
    if (closed) return
    for (q in s.blobIds) {
      val want = held[q].orEmpty()
      val have = AnswerCodec.toBlobIds(_state.value.snapshot.response[q])
      if (want != have) setAnswer(q, AnswerCodec.fromBlobIds(want), null)
    }
    // An entry's files are held under the path of their answer.
    val slots = s.blobSlots(_state.value.snapshot.response).filter { it.path.contains('[') }.map { it.path }.toSet()
    for ((path, want) in held) {
      if (path !in slots) continue
      val have = AnswerCodec.toBlobIds(ResponsePath.get(_state.value.snapshot.response, path))
      if (want != have) setAnswer(path, AnswerCodec.fromBlobIds(want), null)
    }
  }

  /**
   * A shot of this record may still be on its way to the form (the person came back from the camera and pressed Submit
   * or Back at once). Wait for it, for at most ten seconds, so the photo arrives in an open form and goes with the
   * record or into its draft. Normally this takes well under a second.
   */
  private suspend fun waitForShots() {
    val s = session ?: return
    val record = openedRecord ?: return
    if (app.photoResults.pendingShots(record) == 0) return
    val note = app.getString(org.gratisgis.field.R.string.photo_saving)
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

  /** The number of this form's opening of its record (see `PhotoResultHolder.generation`). */
  private var openedGeneration: Long? = null

  private fun clearHolder(closeRecord: Boolean = true) {
    if (closeRecord) openedRecord?.let { app.photoResults.closeRecord(it) }
    session?.blobIds?.forEach { app.photoResults.clear(it) }
    session?.let { s ->
      val response = _state.value.snapshot.response
      s.blobSlots(response).filter { it.path.contains('[') }.forEach { app.photoResults.clear(it.path) }
    }
    app.photoResults.clear(LAYER_ATTACHMENTS_KEY)
  }

  /** The form's own remove button: the photo goes from the answer and from the device. */
  fun removePhoto(questionKey: String, blobId: String) {
    app.photoResults.remove(questionKey, blobId)
    viewModelScope.launch { runCatching { app.blobStore.delete(blobId) } }
  }

  fun addEntry(groupPath: String) {
    val s = session ?: return
    if (closed) return
    viewModelScope.launch {
      try {
        answerLock.withLock {
          if (closed) return@withLock
          _state.update { it.copy(snapshot = s.addEntry(it.snapshot, groupPath), message = null) }
          persist()
        }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  fun removeEntry(groupPath: String, index: Int) {
    val s = session ?: return
    if (closed) return
    viewModelScope.launch {
      try {
        answerLock.withLock {
          if (closed) return@withLock
          // The entry's files go with it: out of the holder and off the device.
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
          for (id in gone) runCatching { app.blobStore.delete(id) }
          persist()
        }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /** A signature was drawn: keep the PNG as the question's attachment. */
  fun saveSignature(questionKey: String, png: ByteArray) {
    viewModelScope.launch {
      try {
        val owner = scope ?: error("Signed out")
        val row = MediaSaver(app.blobStore).saveBytes(photoTarget(questionKey), owner, png, "png", "image/png", "signature.png")
        app.photoResults.add(questionKey, row.id)
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /** A picture chosen from the gallery for a photo question: shrunk and stored like a camera photo. */
  fun addGalleryPhotos(questionKey: String, uris: List<Uri>) {
    viewModelScope.launch {
      try {
        val owner = scope ?: error("Signed out")
        val importer = GalleryPhotoImporter(PhotoSaver(app.blobStore))
        // A photo question holds its author's maxCount (one when unset), as the web form does.
        val cap = _state.value.model?.photoCap(questionKey)
        val room = cap?.let { (it - app.photoResults.photos.value[questionKey].orEmpty().size).coerceAtLeast(0) }
        val take = if (room == null) uris.take(GalleryPhotoImporter.MAX_PICK) else uris.take(room)
        if (room != null && uris.size > room) {
          _state.update { it.copy(message = getApplication<Application>().getString(FormsR.string.form_photo_limit)) }
        }
        // One unreadable picture does not stop the rest of a multi-pick.
        for (uri in take) {
          try {
            val row = importer.import(getApplication<Application>().contentResolver, photoTarget(questionKey), owner, uri)
            app.photoResults.add(questionKey, row.id)
          } catch (_: UnreadablePhotoException) {
            _state.update { it.copy(message = getApplication<Application>().getString(FormsR.string.form_photo_unreadable)) }
          }
        }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /** How many more recordings or files question [questionKey] takes, or null for any. */
  fun fileRoom(questionKey: String): Int? = _state.value.model?.fileCap(questionKey)

  /** A file the person picked for a file question: copy it into app-private storage. */
  fun addPickedFile(questionKey: String, uri: Uri) {
    viewModelScope.launch {
      try {
        val room = fileRoom(questionKey)
        if (room != null && app.photoResults.photos.value[questionKey].orEmpty().size >= room) {
          _state.update { it.copy(message = getApplication<Application>().getString(FormsR.string.form_file_limit)) }
          return@launch
        }
        val owner = scope ?: error("Signed out")
        val resolver = getApplication<Application>().contentResolver
        var name: String? = null
        resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
          if (c.moveToFirst()) name = c.getString(0)
        }
        val mime = resolver.getType(uri) ?: "application/octet-stream"
        // The question's own cap, never above the portal's, as the web does.
        val cap = question(questionKey)?.maxBytes?.takeIf { it > 0 }?.let { minOf(it, MediaSaver.MAX_ATTACHMENT_BYTES) }
          ?: MediaSaver.MAX_ATTACHMENT_BYTES
        val ext = MediaSaver.safeExtension(name, "bin")
        val input = resolver.openInputStream(uri) ?: error("The file could not be opened.")
        val row = input.use {
          MediaSaver(app.blobStore).copyFrom(
            photoTarget(questionKey), owner, it, ext, mime, name ?: "file.$ext", cap,
          )
        }
        app.photoResults.add(questionKey, row.id)
      } catch (e: FileTooLargeException) {
        val text = sizeText(e.limitBytes)
        _state.update { it.copy(message = getApplication<Application>().getString(FormsR.string.form_file_too_large, text)) }
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  private fun sizeText(bytes: Long): String = when {
    bytes >= 1024 * 1024 -> "${(bytes / (1024.0 * 1024.0)).let { if (it == Math.floor(it)) it.toLong().toString() else String.format(java.util.Locale.ROOT, "%.1f", it) }} MB"
    else -> "${(bytes + 1023) / 1024} KB"
  }

  /** A barcode was read: it becomes the question's answer, as if typed. */
  fun scanned(questionKey: String, text: String) {
    setAnswer(questionKey, JsonPrimitive(text), null)
  }

  /** The receiver's latest position for a location question, or null with no fix. */
  override fun currentLocation(): Pair<Double, Double>? {
    val fix = app.locationSource.state.value.fix ?: return null
    // An old fix is no fix: the form says there is none rather than using where the person was.
    if (GpsBanners.isStale(fix, app.locationSource.nowElapsedMs())) return null
    receiverFix = fix
    return fix.lat to fix.lon
  }

  /** What the pick-on-map sheet draws: the collection's map, as the main map does, cached for offline when downloaded. */
  override val mapRepository get() = app.mapRepository
  override val pickNames get() = app.pickNames
  override val pickAccount: String? get() = app.pickAccount()
  override val online get() = app.connectivity.online
  override val mapCollectionId: String get() = collectionId

  /** Where the pick-on-map sheet opens: the question's answer if it has one, else the receiver's fix, else null. */
  fun pickerStart(questionKey: String): Pair<Double, Double>? {
    val (lat, lng) = AnswerCodec.geopointText(_state.value.snapshot.response[questionKey])
    val typed = lat.toDoubleOrNull()?.let { a -> lng.toDoubleOrNull()?.let { b -> a to b } }
    // The fix is only read here: it is not handed to the question, so cancelling leaves no receiver fix behind.
    return typed ?: app.locationSource.state.value.fix?.takeIf { !GpsBanners.isStale(it, app.locationSource.nowElapsedMs()) }?.let { it.lat to it.lon }
  }

  /** The point picked on the map: a hand-placed answer, with no receiver fix behind it. */
  fun pickedOnMap(questionKey: String, lat: Double, lon: Double) {
    receiverFix = null
    setAnswer(questionKey, AnswerCodec.geopoint(lat.toString(), lon.toString()), null)
  }

  /** The question as the form declares it, for the caps a recorder or picker honours. */
  override fun question(id: String) = _state.value.model?.find(id.substringAfterLast('.').substringBefore('['))

  /** The answer held at an answer path (an entry of a repeating group included), or null. */
  override fun answerAt(path: String): JsonElement? = org.gratisgis.field.feature.forms.model.ResponsePath.get(_state.value.snapshot.response, path)

  /** A scope that outlives the capture overlays, for saving a clip the overlay is closing on. */
  val saveScope get() = viewModelScope

  val blobStore get() = app.blobStore
  val photoResults get() = app.photoResults
  fun account(): org.gratisgis.field.core.database.AccountScope? = scope

  /** The person has read the form change warning: the record now counts as started on this schema. */
  fun dismissDrift() {
    capturedHash = layer.schemaHash
    _state.update { it.copy(driftWarning = false) }
    viewModelScope.launch { runCatching { persist() } }
  }

  /** Write the draft now. */
  private suspend fun persist(arrived: Map<String, List<String>> = emptyMap()) {
    if (submitted || closed) return
    if (session == null) {
      // The form is still opening: there is nothing in it to save yet. Remember the ask, and make it once it is open.
      if (opening) persistWanted = true
      return
    }
    val owner = scope ?: return
    persistLock.withLock {
      if (closed) return
      val snap = _state.value.snapshot
      // Files that arrived after the screen was torn down belong to their questions.
      var response = snap.response
      for ((path, ids) in arrived) {
        val have = AnswerCodec.toBlobIds(ResponsePath.get(response, path))
        response = ResponsePath.set(response, path, AnswerCodec.fromBlobIds(have + ids.filter { it !in have }))
      }
      var id = _state.value.draftId
      // The first write of a form that opened with no draft is an insert, never a replacement: if a row appeared under
      // its id since it looked, that row is someone's work. Both are kept, and this form goes on under an id of its own.
      // (This only happens in that race, before anything is attached to the id, such as a held photo.)
      if (!openedFromRow && !wroteOnce && app.db.drafts().get(id) != null) {
        // Anything held under the old id (a photo, a kept drawing) would stay behind with the other row, so then the form
        // does not go on under a new id: it writes nothing and says so, and the other row is left as it is.
        val held = _state.value.attachments.isNotEmpty() || shapeDrafts.keys.value.isNotEmpty() ||
          app.db.blobs().forFeature(collectionId, layer.dataLayerId, layer.layerKey, id).isNotEmpty()
        if (held) {
          _state.update {
            it.copy(message = "Another draft already uses this record's place, so this form could not save. Close it and open it again. Nothing was written over the other draft.")
          }
          return
        }
        val next = UUID.randomUUID().toString()
        // The photo holder's record and the drawings' file follow the new id, so what is added from now on lands on this form.
        val oldRecord = openedRecord
        if (oldRecord != null) {
          openedGeneration?.let { app.photoResults.closeRecord(oldRecord, it) }
          val key = org.gratisgis.field.feature.camera.PhotoTarget.recordKey(collectionId, layer.dataLayerId, layer.layerKey, next)
          app.photoResults.openRecord(key, ClipResolver { t -> LateClips.resolveOpen(_state.value.snapshot, t) })
          openedRecord = key
          openedGeneration = app.photoResults.generation(key)
        }
        OpenDrafts.release(id, this)
        OpenDrafts.claim(next, this)
        attachShapeDrafts(next)
        id = next
        _state.update { it.copy(draftId = id) }
      }
      // A feature placed on the map is worth keeping even with no answers
      // yet: it carries the place, which is the work. Only a draft with
      // neither is not. Held photos count too: the draft is how they are found again.
      if (response.isEmpty() && geometry == null && _state.value.attachments.isEmpty() && shapeDrafts.keys.value.isEmpty()) {
        app.db.drafts().delete(id)
        return
      }
      app.db.drafts().upsert(
        DraftEntity(
          id = id,
          collectionId = collectionId,
          formId = formId ?: layer.layerKey,
          layerKey = layer.layerKey,
          dataLayerId = layer.dataLayerId,
          responseJson = EntryIds.stamp(ClassPreset.stamp(RelatedParent.stamp(SchemaDrift.stamp(response, capturedHash), parent), classPreset), snap.entryIds, snap.entryLineage).toString(),
          updatedAt = Instant.now().toString(),
          ownerUserId = owner.userId,
          portal = owner.portal,
          geometryJson = geometry?.toString(),
          gpsFixJson = gpsFix?.toEngineJson()?.toString(),
        ),
      )
      wroteOnce = true
    }
  }

  fun saveDraft() {
    viewModelScope.launch {
      try {
        persist()
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      }
    }
  }

  /** What to do once the draft is written, kept for "Try again" after a failed leave. */
  private var leaveDone: (() -> Unit)? = null

  /** A leave is running (it waits for a clip, then writes the draft): a second Back beside it does nothing. */
  @Volatile private var leaving = false

  /**
   * Leave with the draft written. When the write fails the form stays open and [FormCaptureState.leaveFailed] asks the
   * person; closing now would lose what they typed since the last save without a word.
   */
  fun leave(onDone: () -> Unit) {
    // A submit under way ends the screen itself; a leave beside it would write the draft while the record is sent.
    if (submitting || leaving) return
    leaving = true
    leaveDone = onDone
    viewModelScope.launch {
      try {
        waitForShots()
        val still = getApplication<Application>().getString(org.gratisgis.field.R.string.draft_still_saving)
        // A slow disk is not a failure: say so after a moment, without closing or giving up.
        val slow = launch {
          kotlinx.coroutines.delay(STILL_SAVING_MS)
          _state.update { if (it.message == null) it.copy(message = still) else it }
        }
        // Under answerLock, like submit(): an answer still in the engine call finishes first, so
        // the draft written on the way out holds the last thing typed.
        val saved = try {
          answerLock.withLock { persist() }
          true
        } catch (c: kotlinx.coroutines.CancellationException) {
          throw c
        } catch (_: Throwable) {
          false
        }
        slow.cancel()
        _state.update { if (it.message == still) it.copy(message = null) else it }
        if (!saved) {
          _state.update { it.copy(leaveFailed = true) }
          return@launch
        }
        finishLeave(onDone)
      } finally {
        leaving = false
      }
    }
  }

  /** "Try again" after a failed leave. */
  fun retryLeave() {
    val done = leaveDone ?: return
    _state.update { it.copy(leaveFailed = false) }
    leave(done)
  }

  /** "Stay": the form stays as it is, and the draft is still written as the person types. */
  fun stayAfterFailedSave() {
    leaveDone = null
    _state.update { it.copy(leaveFailed = false) }
  }

  /** "Leave without saving", after the person confirmed it: what was typed since the last save is lost. */
  fun leaveWithoutSaving() {
    val done = leaveDone ?: return
    _state.update { it.copy(leaveFailed = false) }
    finishLeave(done)
  }

  private fun finishLeave(onDone: () -> Unit) {
    // Once: a discard or a submit that ended during a slow leave has closed the form already.
    if (closed) return
    // Nothing more from this form: stop following the photo holder and
    // leave it clean for the next one.
    closed = true
    OpenDrafts.release(_state.value.draftId, this)
    photoWatch?.cancel()
    blobWatch?.cancel()
    clearHolder()
    onDone()
  }

  /** Throw the feature away: its draft, its photos and the answers. The caller has confirmed. */
  fun discard(onDone: () -> Unit) {
    viewModelScope.launch {
      // A photo still being saved goes with the rest.
      waitForShots()
      // Closed first, so nothing in flight writes the draft back.
      closed = true
      OpenDrafts.release(_state.value.draftId, this)
      shapeWalker.stop()
      shapeDrafts.discard()
      photoWatch?.cancel()
      blobWatch?.cancel()
      val id = _state.value.draftId
      runCatching {
        scope?.let { app.blobStore.deleteForFeature(it, collectionId, layer.dataLayerId, layer.layerKey, id) }
      }
      // Under the persist lock, so a write already under way cannot put the draft back after it is deleted.
      runCatching { persistLock.withLock { app.db.drafts().delete(id) } }
      clearHolder()
      onDone()
    }
  }

  /** The GPS accuracy requirement in force for this collection on this device, resolved by the shared engine. */
  private suspend fun gpsRequiredM(engine: org.gratisgis.field.core.engine.FieldEngine): Double? {
    val collectionM = runCatching { GpsRequirement.requiredM(app.db.collections().get(collectionId)?.dataJson) }.getOrNull()
    return runCatching {
      FieldEnginePlacement { engine }.judge(gpsFix?.accuracyM, collectionM, app.settings.gpsRequiredM).requiredM
    }.getOrNull()
  }

  /** How many photos are held for this feature, for the confirmation. */
  suspend fun photoCount(): Int = runCatching {
    app.db.blobs().forFeature(collectionId, layer.dataLayerId, layer.layerKey, _state.value.draftId).size
  }.getOrDefault(0)

  /** [onRefused] hears every refused save (errors on the form, or the screen message), each time, for voice to speak. */
  fun submit(onDone: () -> Unit, onRefused: (errors: Map<String, String>, message: String?) -> Unit = { _, _ -> }) {
    val s = session ?: return
    if (submitting) return
    submitting = true
    viewModelScope.launch {
      _state.update { it.copy(busy = true, message = null) }
      try {
        waitForShots()
        val owner = scope ?: error("Signed out")
        when (val out = s.submit(answerLock.withLock { _state.value.snapshot })) {
          is SubmitOutcome.Invalid -> {
            _state.update { it.copy(snapshot = out.snapshot) }
            val (reloaded, note) = healAfterRefusal()
            if (reloaded) return@launch
            if (note != null) _state.update { it.copy(message = note) }
            onRefused(out.snapshot.errors, note)
          }
          is SubmitOutcome.Valid -> {
            val engine = app.engine.await()
            val featureId = _state.value.draftId
            // A record placed by the form's location question takes its geometry from the answer, which is not an attribute.
            val qid = locationQuestionId
            val answers = if (placeByForm && qid != null) {
              val point = FormPlacement.pointOf(out.properties[qid])
              if (point == null) {
                val m = getApplication<Application>().getString(org.gratisgis.field.feature.forms.R.string.form_location_required)
                _state.update { it.copy(message = m) }
                onRefused(emptyMap(), m)
                return@launch
              }
              geometry = point
              JsonObject(out.properties - qid)
            } else out.properties
            // A related record carries its parent's key, from the link the last download or provision kept.
            val link = parent?.let {
              RelatedLinks.parentLinkOf(RelatedLinks.load(app.db, collectionId), layer.dataLayerId, layer.layerKey)
                ?: error(getApplication<Application>().getString(org.gratisgis.field.R.string.related_link_gone))
            }
            val gpsStamped = FieldEnginePlacement { engine }.stampGps(
              layer.fieldsJson,
              FeatureStamps.submission(engine, layer, answers, owner.userId),
              geometry,
              gpsFix,
              requiredAccuracyM = gpsRequiredM(engine),
            )
            val forParent = parent
            val withParent = if (link != null && forParent != null) forParent.applyTo(gpsStamped, link) else gpsStamped
            val classed = withClassPreset(withParent, out.snapshot)
            // A new record placed on the map links itself to the parent it falls in (the layer's link rules).
            // One match fills the key; none or several ask the person. Go back leaves the form as it was.
            val linked = if (forParent == null) linkToParent(engine, classed) ?: run { onRefused(emptyMap(), null); return@launch } else classed
            // The layer's calculation and check rules, from the pick lists the phone holds. A blocking check
            // refuses the save here with its message; the portal runs the same rules and has the last word.
            val stamped = DeviceRuleRunnerHelper.run(app.db, app.portal, engine, collectionId, layer, linked, "create")
              ?.let { res ->
                if (res.blocked.isNotEmpty()) {
                  val m = res.blocked.joinToString(" ")
                  _state.update { it.copy(message = m) }
                  onRefused(emptyMap(), m)
                  return@launch
                }
                // A check that only warns is shown once; the same record goes through on the next save, so the person
                // has seen it and chose to keep the value.
                if (res.warnings.isNotEmpty() && warnedRecord != res.properties.toString()) {
                  warnedRecord = res.properties.toString()
                  val m = res.warnings.joinToString(" ") + " " + getApplication<Application>().getString(org.gratisgis.field.R.string.rules_warn_save_again)
                  _state.update { it.copy(message = m) }
                  onRefused(emptyMap(), m)
                  return@launch
                }
                res.properties
              } ?: linked
            // Files for a question the engine pruned (it was hidden) are not
            // part of the record: they would otherwise go up with it.
            val kept = out.blobs.values.flatten().toSet()
            for (row in app.db.blobs().forFeature(collectionId, layer.dataLayerId, layer.layerKey, featureId)) {
              if (row.fieldKey != null && row.id !in kept) app.blobStore.delete(row.id)
            }
            // The photos may be sent now. This comes before the insert is
            // queued, never after: a drain between the two would send the
            // record without them. Released photos with no queued insert
            // are skipped by the drain, so a failure below loses nothing.
            app.blobStore.release(owner, collectionId, layer.dataLayerId, layer.layerKey, featureId)
            // Before the insert is queued, so the drain that the queue change starts sees the Undo window and waits it out.
            app.lastCapture.value = FieldApplication.LastCapture(
              collectionId, layer.dataLayerId, layer.layerKey, featureId,
              leftBlank = WebOnlyQuestions.leftBlank(WebOnlyQuestions.of(s.model, out.snapshot)),
            )
            try {
            FeatureQueue(app.db, engine).enqueue(
              FeatureEdit(
                collectionId = collectionId,
                op = "insert",
                dataLayerId = layer.dataLayerId,
                layerKey = layer.layerKey,
                globalId = featureId,
                geometry = geometry,
                // A file an entry holds is named in its answer by a placeholder until the file has gone up.
                properties = s.keepEntryFiles(out.properties, stamped),
                schemaHash = layer.schemaHash,
                ownerUserId = owner.userId,
                portal = owner.portal,
              ),
            )
            } catch (t: Throwable) {
              app.lastCapture.value = null
              throw t
            }
            submitted = true
            closed = true
            OpenDrafts.release(_state.value.draftId, this)
            sketchDrafts.clear()
            // A walk still running would put its points back into the drawings that were just cleared.
            shapeWalker.stop()
            shapeDrafts.clear()
            photoWatch?.cancel()
            blobWatch?.cancel()
            clearHolder()
            // Under the persist lock, so a save already under way cannot put the draft back after it is deleted. The delete
            // is not cancelled with the screen: the record is already queued, so a draft left behind would show as unsent work.
            withContext(NonCancellable) { persistLock.withLock { app.db.drafts().delete(featureId) } }
            _state.update { it.copy(snapshot = out.snapshot) }
            onDone()
          }
        }
      } catch (t: Throwable) {
        val m = t.message ?: t.toString()
        _state.update { it.copy(message = m) }
        onRefused(emptyMap(), m)
      } finally {
        submitting = false
        _state.update { it.copy(busy = false) }
      }
    }
  }

  private var parentAnswer: CompletableDeferred<ParentCandidate?>? = null

  /** The properties with the parent's key filled, or null when the person went back. */
  private suspend fun linkToParent(engine: org.gratisgis.field.core.engine.FieldEngine, properties: JsonObject): JsonObject? {
    // An engine error must not block the save: the portal decides when the device could not.
    val result = try {
      ParentLinker(app.db, engine).apply(collectionId, layer, properties, geometry, app.accountScope())
    } catch (e: kotlin.coroutines.cancellation.CancellationException) {
      throw e
    } catch (e: Exception) {
      return properties
    }
    var next = result.properties
    for (choice in result.choices) {
      val answer = CompletableDeferred<ParentCandidate?>()
      parentAnswer = answer
      _state.update { it.copy(parentChoice = ParentChoiceAsk(choice, result.parentNames[choice.ruleId].orEmpty())) }
      val picked = answer.await()
      parentAnswer = null
      _state.update { it.copy(parentChoice = null) }
      if (picked == null) return null
      next = JsonObject(ParentChoices.apply(next, choice, picked))
    }
    return next
  }

  /** The person's answer to the parent question: a candidate, or null for Go back. */
  fun chooseParent(picked: ParentCandidate?) {
    parentAnswer?.complete(picked)
  }

  override fun onCleared() {
    OpenDrafts.release(_state.value.draftId, this)
    shapeWalker.stop()
    shapeDrafts.flush()
    parentAnswer?.complete(null)
    // The answers are written after every change; this only covers a change still in flight when the screen is torn
    // down. Off the main thread: a slow disk must never hold the UI.
    // The record stays open until its draft is written (as in leave()): a clip still being saved arrives in the holder,
    // goes into that draft, and a clip that comes after the record is closed takes the late path, which writes after it.
    val record = openedRecord
    val write = !submitted && !closed && session != null
    val holder = app.photoResults
    // Which opening of the record this form is: the record may be reopened before the delayed save below runs.
    val opening = openedGeneration
    // What the form already saw is in its answers; only files arriving during the final wait are new.
    if (record != null && opening != null) org.gratisgis.field.feature.camera.TearDownHandOver.discardEarlier(holder, record, opening)
    clearHolder(closeRecord = false)
    TearDownWrites.begin()
    // The answers are written at once, not after the wait for a shot in flight below; a form opened on the same draft
    // right after waits for this write (see TearDownWrites.settleDraft) and so reads what was typed.
    val closingDraftId = _state.value.draftId
    if (write) TearDownWrites.beginDraft(closingDraftId)
    CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
      try {
      if (write) {
        try {
          FormLoadHooks.beforeTearDownWrite?.invoke()
          runCatching { persist() }
        } finally {
          TearDownWrites.endDraft(closingDraftId)
        }
      }
      if (record == null || opening == null) return@launch
      when (val outcome = org.gratisgis.field.feature.camera.TearDownHandOver.decide(holder, record, opening, write, PHOTO_WAIT_MS)) {
        // The record was reopened meanwhile: the new form owns its draft and its open state, and takes what arrived here.
        is org.gratisgis.field.feature.camera.TearDownHandOver.Outcome.HandOver -> outcome.files.forEach { holder.add(it.questionKey, it.blobId) }
        is org.gratisgis.field.feature.camera.TearDownHandOver.Outcome.Save -> {
          if (write) runCatching { persist(outcome.arrived) }
          holder.closeRecord(record, opening)
        }
      }
      } finally {
        TearDownWrites.end()
      }
    }
    super.onCleared()
  }

  /** The wording of a question's kind that [ClassPreset.typed] reads a value by. */
  private fun presetKind(q: org.gratisgis.field.feature.forms.model.FormQuestion): String? = when (q.kind) {
    org.gratisgis.field.feature.forms.model.QuestionKind.NUMBER -> "number"
    org.gratisgis.field.feature.forms.model.QuestionKind.INTEGER -> "integer"
    org.gratisgis.field.feature.forms.model.QuestionKind.BOOLEAN -> "boolean"
    else -> null
  }

  /**
   * A tapped class's value on a field the person could not have answered: not on the form, hidden by its rules, or
   * read only and left empty. Whatever the form holds for the field wins, so an edit (or a calculation) is kept.
   */
  private fun withClassPreset(properties: JsonObject, snapshot: FormSnapshot): JsonObject {
    val c = classPreset ?: return properties
    val existing = properties[c.field]
    if (existing != null && existing !is JsonNull) return properties
    val q = session?.model?.find(c.field)
    val state = snapshot.states[c.field]
    val editable = q != null && state?.visible != false && state?.readOnly != true
    if (editable) return properties
    // A styling field the layer no longer has would only plant a stray key: nothing is written.
    val type = if (q != null) presetKind(q) else (fieldType(c.field) ?: return properties)
    return JsonObject(properties + (c.field to c.typed(type)))
  }

  /** A layer field's declared type, for a preset on a field that is not on the form. */
  private fun fieldType(name: String): String? = runCatching {
    json.parseToJsonElement(layer.fieldsJson).jsonArray
      .map { it.jsonObject }
      .firstOrNull { (it["name"] as? JsonPrimitive)?.content == name }
      ?.let { (it["type"] as? JsonPrimitive)?.content ?: "" }
  }.getOrNull()

  /** The id of the first barcode question outside a repeating group, or null. */
  private fun firstBarcodeId(questions: List<org.gratisgis.field.feature.forms.model.FormQuestion>): String? {
    for (q in questions) {
      if (q.kind == org.gratisgis.field.feature.forms.model.QuestionKind.BARCODE) return q.id
      if (!q.repeat) firstBarcodeId(q.children)?.let { return it }
    }
    return null
  }
}

/** Which form has a draft open now, so a second screen cannot open the same draft (see [FormCaptureViewModel.load]). */
object OpenDrafts {
  private val open = java.util.concurrent.ConcurrentHashMap<String, Any>()

  /** True when [id] is now this owner's, or already was; false when another form has it open. */
  internal fun claim(id: String, owner: Any): Boolean {
    val before = open.putIfAbsent(id, owner)
    return before == null || before === owner
  }

  internal fun release(id: String, owner: Any) {
    open.remove(id, owner)
  }
}

/** How long a form waits for a shot still being saved before it submits or closes anyway. */
private const val PHOTO_WAIT_MS = 10_000L

/**
 * The saves a closed form still has to make (see onCleared). Tests that reset the database wait for them first, so a
 * draft from the previous test's form is never written into the next test's empty database.
 */
object TearDownWrites {
  private val open = java.util.concurrent.atomic.AtomicInteger()
  private val byDraft = java.util.concurrent.ConcurrentHashMap<String, java.util.concurrent.atomic.AtomicInteger>()

  internal fun beginDraft(id: String) { byDraft.computeIfAbsent(id) { java.util.concurrent.atomic.AtomicInteger() }.incrementAndGet() }
  internal fun endDraft(id: String) { byDraft[id]?.decrementAndGet() }

  /** Wait (at most [timeoutMs]) until a form closed on the draft [id] has written it. False when the time ran out. */
  suspend fun settleDraft(id: String, timeoutMs: Long = 5_000L): Boolean {
    val until = System.nanoTime() + timeoutMs * 1_000_000L
    while ((byDraft[id]?.get() ?: 0) > 0) {
      if (System.nanoTime() > until) return false
      kotlinx.coroutines.delay(10)
    }
    return true
  }

  internal fun begin() { open.incrementAndGet() }
  internal fun end() { open.decrementAndGet() }

  /** True once none is left, or false after [timeoutMs]. */
  suspend fun settle(timeoutMs: Long = 15_000L): Boolean {
    val until = System.nanoTime() + timeoutMs * 1_000_000L
    while (open.get() > 0) {
      if (System.nanoTime() > until) return false
      kotlinx.coroutines.delay(25)
    }
    return true
  }
}

/** How long a leave writes the draft before it says it is still saving. */
private const val STILL_SAVING_MS = 3_000L

/**
 * A test's way to hold a form's load still at the point where its saved draft has not been read yet (see
 * [FormCaptureViewModel.load]). Nothing sets it in the app.
 */
internal object FormLoadHooks {
  @Volatile var beforeDraftRead: (suspend () -> Unit)? = null

  /** A closed form's write of its answers, held for a test (see [FormCaptureViewModel.onCleared]). */
  @Volatile var beforeTearDownWrite: (suspend () -> Unit)? = null

  /** How long a form being opened waits for the write of a form just closed on the same draft; shortened by a test. */
  @Volatile var settleTimeoutMs: Long = 5_000L

  /** The same, just after the draft row was read and before anything is done with what was found. */
  @Volatile var afterDraftRead: (suspend () -> Unit)? = null

  /** The same for an edit's load, once the record is read and before its form is built. */
  @Volatile var beforeEditOpen: (suspend () -> Unit)? = null
}
