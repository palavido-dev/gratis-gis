// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.feature.forms.FieldEngineFormEngine
import org.gratisgis.field.feature.forms.FormReadout
import org.gratisgis.field.feature.sync.CollectionFieldAccess
import org.gratisgis.field.feature.sync.mayDelete
import org.gratisgis.field.feature.sync.mayEdit
import org.gratisgis.field.feature.forms.FormSession
import org.gratisgis.field.feature.forms.ReadoutRow
import org.gratisgis.field.feature.forms.ReadoutWords
import org.gratisgis.field.feature.forms.R as FormsR
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.sync.RelatedLinks
import org.gratisgis.field.feature.sync.RelatedRow
import org.gratisgis.field.feature.sync.RelatedRows
import java.util.Locale

data class FeatureDetailsState(
  val loading: Boolean = true,
  /** The feature is not on this device (any more). */
  val missing: Boolean = false,
  /** The portal answered that the record is not there: deleted, or no longer visible to this person. Also sets [missing]. */
  val goneOnPortal: Boolean = false,
  /** The portal could not be asked or did not answer: not "gone", so the sheet offers Try again. */
  val unreachable: Boolean = false,
  val layerLabel: String = "",
  val rows: List<ReadoutRow> = emptyList(),
  /** "lat, lon" for a point; a count of vertices for a line or polygon. */
  val place: String? = null,
  val kind: GeometryKind? = null,
  /** An edit or the feature itself is waiting to be sent. */
  val queued: Boolean = false,
  /** The portal refused the record: it can only be discarded. */
  val refused: Boolean = false,
  /** The layer allows adding, so editing and deleting are offered (the same test the web field app uses). */
  val canEdit: Boolean = false,
  /** The portal lets this account delete it (the delete button's own test; Edit has its own). */
  val canDelete: Boolean = false,
  /** Whether the shape can be moved vertex by vertex here. */
  val canMove: Boolean = false,
  /** The feature has a shape to walk to. */
  val hasGeometry: Boolean = false,
  /** The own-edit window: Closed hides edit, move and delete, Open says how long is left. */
  val window: EditWindow = EditWindow.Unlimited,
  /** The feature's pictures, for the thumbnail strip. Filled in after the rows, so the sheet is not held up. */
  val photos: List<FeaturePhoto> = emptyList(),
  /** The feature's related records, per related table. Filled in after the rows, like [photos]. */
  val related: List<RelatedSection> = emptyList(),
  /** What a related record's form says it is for ("For Outfall 12"): the feature's own title, else its layer's name. */
  val title: String = "",
  /** What the feature is called under the big title: the layer's name, or a related record's own record name ("Sampling visit"). */
  val subtitle: String = "",
  /** For a related record: the parent's title, for the back link at the top ("SW-03 Outfall at Mill Creek"). */
  val parentTitle: String? = null,
  /** "Last edited Dec 3, 2026, 3:45 PM", from the feature's own edit time; null when it carries none. */
  val lastEdited: String? = null,
  val confirmDelete: Boolean = false,
  /** What the delete confirmation says about the feature's related records. */
  val deleteWarning: DeleteWarning = DeleteWarning.Plain,
  val busy: Boolean = false,
  val message: String? = null,
)

/** What deleting a feature does to its related records, for the confirmation. */
sealed interface DeleteWarning {
  /** No related records go with it. */
  data object Plain : DeleteWarning

  /** These go with it, per related table: its label and count. [unknown] when a table could not be counted (offline, live). */
  data class Related(val tables: List<Pair<String, Int>>, val unknown: Boolean) : DeleteWarning

  /** A related table refuses the delete while it has records: they have to go first. */
  data class Blocked(val label: String, val count: Int) : DeleteWarning
}

/**
 * The details sheet's model (design `1h`): the feature the person
 * tapped, read in read mode through the form's questions, and the
 * delete that goes through the same queue as every other edit.
 */
class FeatureDetailsViewModel(application: Application, private val ref: FeatureRef) : AndroidViewModel(application) {

  private val app get() = getApplication<Application>() as FieldApplication
  private val loader = FeatureLoader(app)
  private var loaded: LoadedFeature? = null

  private val _state = MutableStateFlow(FeatureDetailsState())
  val state: StateFlow<FeatureDetailsState> = _state

  /** The feature's geometry, for the map to highlight it. Null until read. */
  val geometry: JsonObject? get() = loaded?.geometry

  init {
    viewModelScope.launch { load() }
  }

  /** Ask again after the portal could not be reached. */
  fun retry() {
    _state.update { it.copy(loading = true, unreachable = false, missing = false, goneOnPortal = false) }
    viewModelScope.launch { load() }
  }

  private suspend fun load() {
    try {
      val feature = when (val result = loader.loadResult(ref)) {
        is FeatureResult.Found -> result.feature
        FeatureResult.Unreachable -> {
          _state.update { it.copy(loading = false, unreachable = true) }
          return
        }
        FeatureResult.Gone -> {
          _state.update { it.copy(loading = false, missing = true) }
          return
        }
        FeatureResult.Deleted -> {
          _state.update { it.copy(loading = false, missing = true, goneOnPortal = true) }
          return
        }
      }
      loaded = feature
      val form = FormSchemas.forLayer(app, feature.layer)
      val words = ReadoutWords(
        yes = app.getString(FormsR.string.form_yes),
        no = app.getString(FormsR.string.form_no),
        notSet = app.getString(R.string.details_not_set),
        unnamedFile = app.getString(FormsR.string.form_stored_unnamed),
        drawing = app.getString(FormsR.string.form_sketch_desc),
        tooLarge = app.getString(FormsR.string.form_value_too_large),
        points = { n, max -> app.getString(if (max == 1) FormsR.string.form_hotspot_count_one else FormsR.string.form_hotspot_count_other, n, max) },
        shape = { type, answer -> org.gratisgis.field.ui.formcapture.ShapeWords.describe(app.resources, type, answer) },
        shapeUnreadable = app.getString(FormsR.string.form_shape_unreadable),
        photos = { n -> app.resources.getQuantityString(R.plurals.details_photos, n, n) },
      )
      val rows = if (form.tooNewMessage != null) {
        emptyList()
      } else {
        val session = FormSession(form.schema, FieldEngineFormEngine(app.engine.await()))
        // A queued record's photos, voice notes and files wait on this phone and are not in its answers yet.
        val held = if (feature.queued) HeldFiles.load(app.db.blobs().forFeature(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId), feature.account) else HeldFiles.NONE
        val shown = if (held.isEmpty) feature.properties else held.mergedInto(feature.properties)
        val snap = session.open(shown)
        FormReadout.rows(session.model.questions, snap.response, snap.states, words, held.names)
      }
      val vertexEdit = org.gratisgis.field.feature.capture.VertexEdit.of(feature.geometry)
      val collectionData = app.db.collections().get(ref.collectionId)?.dataJson
        ?.let { runCatching { kotlinx.serialization.json.Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
      // What the portal said this account may do through the collection (null: it did not say, so the layer's setting rules).
      val access = CollectionFieldAccess.load(app.db, ref.collectionId, app.accountScope())?.entry(ref.dataLayerId, ref.layerKey)
      val window = OwnEditWindow.of(
        feature.properties,
        OwnEditWindow.windowOf(collectionData),
        // The portal's answer for this account rules when it gave one: an owner or admin on an own-rows-only
        // layer reaches every row and has no window. The layer's own setting is only the fallback.
        layerLimitsToOwnRows = access?.ownRowsOnly ?: (feature.layer.editingPolicy == "own-rows-only"),
        now = java.time.Instant.now(),
        userId = feature.account.userId,
      )
      // Only a record not on the portal yet is judged by adding; one with an unsent update there needs edit rights.
      val unsentNew = feature.onlyOnPhone
      // A refused insert can never be sent (there is no resend), so an edit to it could not succeed: only Delete is offered.
      val open = !feature.refused && access.mayEdit(unsentNew, feature.layer.addable) && window != EditWindow.Closed
      // A related record (a visit) is named by its date, as its row in the parent's list is; a feature by its own name.
      val link = RelatedLinks.parentLinkOf(RelatedLinks.load(app.db, ref.collectionId), ref.dataLayerId, ref.layerKey)
      // The name the map's layer list shows, not the data layer's own.
      val layerName = app.mapRepository.layerNames(ref.collectionId)["${ref.dataLayerId}/${ref.layerKey}"] ?: feature.layer.label
      val title = if (link != null) {
        RelatedRows.rowTitle(RelatedRow(ref.globalId, feature.properties), link.sortField, link.recordName, ::formatDateTime)
      } else {
        RelatedRows.title(feature.properties, feature.layer.fieldsJson) ?: layerName
      }
      val parentTitle = ref.parentRef()?.let { p -> runCatching { parentTitleOf(p) }.getOrNull() }
      _state.update {
        it.copy(
          loading = false,
          layerLabel = layerName,
          title = title,
          // A related record is titled by its date (a visit is known by when it happened), so what the table's summary
          // says about it (an amenity's type, "Trash can") goes first in the line under the title, as in its row in the list.
          subtitle = link?.let { l ->
            listOfNotNull(RelatedRows.rowSubtitle(RelatedRow(ref.globalId, feature.properties), l.sortField, l.summaryField, ::formatDateTime)?.takeIf { it != title }, l.recordName).joinToString("  ·  ")
          } ?: layerName,
          parentTitle = parentTitle,
          lastEdited = lastEditedText(feature.properties),
          rows = rows,
          place = placeText(feature.geometry),
          kind = GeometryKind.from(feature.layer.geometryType),
          queued = feature.queued && !feature.refused,
          refused = feature.refused,
          canEdit = open,
          canDelete = (open || feature.refused) && access.mayDelete(unsentNew, feature.layer.addable),
          canMove = open && vertexEdit != null,
          hasGeometry = feature.geometry != null,
          window = window,
          message = form.tooNewMessage,
        )
      }
      // After the sheet is up: reading the portal for attachments can take a while on a poor link.
      val onPortal = !feature.queued || feature.observationId != null
      loadRelated(feature)
      val refused = FeaturePhotos.takeRefusedDeletes(app, ref, feature.account)
      val photos = FeaturePhotos.find(app, ref, feature.layer, feature.properties, feature.account, onPortal)
      _state.update {
        it.copy(
          photos = photos,
          message = if (refused.isEmpty()) it.message else app.getString(R.string.details_photo_delete_refused, refused.joinToString("; ")),
        )
      }
    } catch (t: Throwable) {
      _state.update { it.copy(loading = false, message = t.message ?: t.toString()) }
    }
  }

  /**
   * Delete one picture the person confirmed. A layer attachment is queued for the portal (offline too) and
   * leaves the strip at once; a photo still only on this phone just loses its file. A form photo answer is
   * not offered here: it goes by editing the record.
   */
  fun openFile(file: org.gratisgis.field.feature.forms.ReadoutFile, context: android.content.Context) {
    viewModelScope.launch {
      val made = AttachedFiles.prepare(app, file)
      val shown = made?.let { AttachedFiles.view(context, app, it) } ?: false
      if (!shown) _state.update { it.copy(message = app.getString(R.string.details_file_unavailable)) }
    }
  }

  fun deletePhoto(photo: FeaturePhoto) {
    val feature = loaded ?: return
    if (!photo.deletable) return
    _state.update { it.copy(photos = it.photos.filterNot { p -> p.id == photo.id }) }
    viewModelScope.launch {
      try {
        if (photo.attachmentId != null) {
          FeaturePhotos.queueDelete(app, ref, feature.account, photo)
        } else if (!FeaturePhotos.deleteLocal(app, photo)) {
          // A drain claimed the file (or finished sending it) between the strip loading and the confirm: it is on the
          // portal or on its way. Read the strip again, so a sent photo shows as the attachment it now is, deletable.
          val onPortal = !feature.queued || feature.observationId != null
          val again = FeaturePhotos.find(app, ref, feature.layer, feature.properties, feature.account, onPortal)
          _state.update { it.copy(photos = again, message = app.getString(R.string.details_photo_sending)) }
        }
      } catch (t: Throwable) {
        _state.update { it.copy(photos = it.photos + photo, message = t.message ?: t.toString()) }
      }
    }
  }

  private suspend fun loadRelated(feature: LoadedFeature) {
    val sections = runCatching { RelatedSectionsLoader(app).load(ref, feature.account) }.getOrNull() ?: return
    _state.update { it.copy(related = sections) }
  }

  /**
   * Read the related records again: the sheet comes back into view after a related record was added (its
   * form is a screen of its own), and the new one must show at once.
   */
  fun refreshRelated() {
    val feature = loaded ?: return
    viewModelScope.launch { loadRelated(feature) }
  }

  /**
   * A date, or a date and time, from a record as this device writes it: "Dec 2, 2026" for a day,
   * "Nov 30, 2026, 2:40 PM" for a moment (shown in the device's own zone). Null when it is neither.
   */
  fun formatDateTime(text: String): String? = runCatching {
    val t = text.replace(' ', 'T')
    val zone = java.time.ZoneId.systemDefault()
    val medium = java.time.format.FormatStyle.MEDIUM
    val short = java.time.format.FormatStyle.SHORT
    if (t.length == 10) {
      java.time.format.DateTimeFormatter.ofLocalizedDate(medium).format(java.time.LocalDate.parse(t))
    } else {
      val instant = runCatching { java.time.OffsetDateTime.parse(t).toInstant() }.getOrNull()
        ?: java.time.LocalDateTime.parse(t).atZone(zone).toInstant()
      java.time.format.DateTimeFormatter.ofLocalizedDateTime(medium, short).withZone(zone).format(instant)
    }
  }.getOrNull()

  /** "Last edited ... on ..." from `_edited_*`, else `_created_*`; the person is named only when the feature carries a name, not an id. */
  private fun lastEditedText(p: JsonObject): String? {
    fun str(k: String) = (p[k] as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
    val at = (str("_edited_at") ?: str("_created_at"))?.let(::formatDateTime) ?: return null
    val by = (str("_edited_by") ?: str("_created_by"))?.takeIf { !Regex("^[0-9a-fA-F-]{32,36}$").matches(it) }
    return if (by != null) app.getString(R.string.details_last_edited_by, by, at) else app.getString(R.string.details_last_edited, at)
  }

  /** The title the parent's own details show, for the back link. */
  private suspend fun parentTitleOf(parent: FeatureRef): String? {
    val f = loader.load(parent) ?: return null
    val link = RelatedLinks.parentLinkOf(RelatedLinks.load(app.db, parent.collectionId), parent.dataLayerId, parent.layerKey)
    return if (link != null) RelatedRows.rowTitle(RelatedRow(parent.globalId, f.properties), link.sortField, link.recordName, ::formatDateTime)
    else RelatedRows.title(f.properties, f.layer.fieldsJson) ?: (app.mapRepository.layerNames(parent.collectionId)["${parent.dataLayerId}/${parent.layerKey}"] ?: f.layer.label)
  }

  /** The language the record name is written into "Add …" with. */
  val language: String get() = app.resources.configuration.locales[0].language

  private fun placeText(geometry: JsonObject?): String? {
    geometry ?: return null
    val type = (geometry["type"] as? JsonPrimitive)?.content
    val coords = geometry["coordinates"] as? JsonArray ?: return null
    return when (type) {
      "Point" -> {
        val lon = (coords.getOrNull(0) as? JsonPrimitive)?.doubleOrNull
        val lat = (coords.getOrNull(1) as? JsonPrimitive)?.doubleOrNull
        if (lon == null || lat == null) null else String.format(Locale.ROOT, "%.6f, %.6f", lat, lon)
      }
      else -> null
    }
  }

  /**
   * Open the delete confirmation. A feature with related tables is counted afresh first, so the warning names
   * what goes with it (the portal is sent that confirmation with the delete, see QueueDrain).
   */
  fun askDelete() {
    val feature = loaded ?: return
    _state.update { it.copy(busy = true) }
    viewModelScope.launch {
      val warning = runCatching { deleteWarning(feature) }.getOrDefault(DeleteWarning.Related(emptyList(), unknown = true))
      _state.update { it.copy(busy = false, confirmDelete = true, deleteWarning = warning) }
    }
  }

  private suspend fun deleteWarning(feature: LoadedFeature): DeleteWarning {
    val cascades = RelatedLinks.cascadesFrom(RelatedLinks.load(app.db, ref.collectionId), ref.dataLayerId, ref.layerKey)
    if (cascades.isEmpty()) return DeleteWarning.Plain
    val sections = RelatedSectionsLoader(app).load(ref, feature.account)
    _state.update { it.copy(related = sections) }
    val counted = cascades.map { link -> link to sections.firstOrNull { it.link == link } }
    counted.firstOrNull { (link, section) -> link.onParentDelete == "block" && (section?.count ?: 0) > 0 }?.let { (link, section) ->
      return DeleteWarning.Blocked(link.label, section?.count ?: 0)
    }
    val tables = counted.mapNotNull { (link, section) -> section?.takeIf { it.count > 0 }?.let { link.label to it.count } }
    val unknown = counted.any { (_, section) -> section == null || section.unavailable }
    return if (tables.isEmpty() && !unknown) DeleteWarning.Plain else DeleteWarning.Related(tables, unknown)
  }

  fun cancelDelete() = _state.update { it.copy(confirmDelete = false) }

  /** Queue the delete; [onDone] runs when it is queued. */
  fun delete(onDone: () -> Unit) {
    val feature = loaded ?: return
    _state.update { it.copy(confirmDelete = false, busy = true, message = null) }
    viewModelScope.launch {
      try {
        loader.queueDelete(ref, feature)
        // Records added under it on this phone and not sent yet are dropped with it, so they never reach
        // the portal pointing at a feature that is gone. Sent ones go with it on the portal.
        // They are found from the queue by their link to this feature, not from the sections the sheet
        // happened to load, which are missing for a live parent whose related summary could not be read.
        val cascades = RelatedLinks.cascadesFrom(RelatedLinks.load(app.db, ref.collectionId), ref.dataLayerId, ref.layerKey)
        for ((link, childId) in RelatedSectionsLoader(app).unsentChildren(ref, feature.account)) {
          if (link !in cascades) continue
          runCatching { loader.dropUnsentChild(ref.collectionId, link, childId, feature.account) }
        }
        onDone()
      } catch (t: Throwable) {
        _state.update { it.copy(message = t.message ?: t.toString()) }
      } finally {
        _state.update { it.copy(busy = false) }
      }
    }
  }
}
