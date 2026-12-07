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
import org.gratisgis.field.feature.forms.FormSession
import org.gratisgis.field.feature.forms.ReadoutRow
import org.gratisgis.field.feature.forms.ReadoutWords
import org.gratisgis.field.feature.forms.R as FormsR
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.sync.RelatedLinks
import org.gratisgis.field.feature.sync.RelatedRows
import java.util.Locale

data class FeatureDetailsState(
  val loading: Boolean = true,
  /** The feature is not on this device (any more). */
  val missing: Boolean = false,
  val layerLabel: String = "",
  val rows: List<ReadoutRow> = emptyList(),
  /** "lat, lon" for a point; a count of vertices for a line or polygon. */
  val place: String? = null,
  val kind: GeometryKind? = null,
  /** An edit or the feature itself is waiting to be sent. */
  val queued: Boolean = false,
  /** The layer allows adding, so editing and deleting are offered (the same test the web field app uses). */
  val canEdit: Boolean = false,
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

  private suspend fun load() {
    try {
      val feature = loader.load(ref)
      if (feature == null) {
        _state.update { it.copy(loading = false, missing = true) }
        return
      }
      loaded = feature
      val form = FormSchemas.forLayer(app, feature.layer)
      val words = ReadoutWords(
        yes = app.getString(FormsR.string.form_yes),
        no = app.getString(FormsR.string.form_no),
        notSet = app.getString(R.string.details_not_set),
        photos = { n -> app.resources.getQuantityString(R.plurals.details_photos, n, n) },
      )
      val rows = if (form.tooNewMessage != null) {
        emptyList()
      } else {
        val session = FormSession(form.schema, FieldEngineFormEngine(app.engine.await()))
        val snap = session.open(feature.properties)
        FormReadout.rows(session.model.questions, snap.response, snap.states, words)
      }
      val vertexEdit = org.gratisgis.field.feature.capture.VertexEdit.of(feature.geometry)
      val collectionData = app.db.collections().get(ref.collectionId)?.dataJson
        ?.let { runCatching { kotlinx.serialization.json.Json.parseToJsonElement(it) as? JsonObject }.getOrNull() }
      val window = OwnEditWindow.of(
        feature.properties,
        OwnEditWindow.windowOf(collectionData),
        layerLimitsToOwnRows = feature.layer.editingPolicy == "own-rows-only",
        now = java.time.Instant.now(),
        userId = feature.account.userId,
      )
      val open = feature.layer.addable && window != EditWindow.Closed
      _state.update {
        it.copy(
          loading = false,
          layerLabel = feature.layer.label,
          title = RelatedRows.title(feature.properties) ?: feature.layer.label,
          rows = rows,
          place = placeText(feature.geometry),
          kind = GeometryKind.from(feature.layer.geometryType),
          queued = feature.queued,
          canEdit = open,
          canMove = open && vertexEdit != null,
          hasGeometry = feature.geometry != null,
          window = window,
          message = form.tooNewMessage,
        )
      }
      // After the sheet is up: reading the portal for attachments can take a while on a poor link.
      val onPortal = !feature.queued || feature.observationId != null
      loadRelated(feature)
      val photos = FeaturePhotos.find(app, ref, feature.layer, feature.properties, feature.account, onPortal)
      _state.update { it.copy(photos = photos) }
    } catch (t: Throwable) {
      _state.update { it.copy(loading = false, message = t.message ?: t.toString()) }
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

  /** A date and time from a related record, in this device's zone and format; null when it is not one. */
  fun formatDateTime(text: String): String? = runCatching {
    val instant = runCatching { java.time.OffsetDateTime.parse(text).toInstant() }.getOrNull()
      ?: java.time.LocalDateTime.parse(text).atZone(java.time.ZoneId.systemDefault()).toInstant()
    java.time.format.DateTimeFormatter.ofLocalizedDateTime(java.time.format.FormatStyle.MEDIUM, java.time.format.FormatStyle.SHORT)
      .withZone(java.time.ZoneId.systemDefault())
      .format(instant)
  }.getOrNull()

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
        val cascades = RelatedLinks.cascadesFrom(RelatedLinks.load(app.db, ref.collectionId), ref.dataLayerId, ref.layerKey)
        for (section in _state.value.related.filter { it.link in cascades }) {
          for (row in section.rows.filter { it.pending }) {
            runCatching { loader.dropUnsentChild(ref.collectionId, section.link, row.globalId, feature.account) }
          }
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
