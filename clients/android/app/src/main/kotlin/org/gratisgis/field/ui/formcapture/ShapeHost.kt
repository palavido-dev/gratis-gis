// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapRepository

/** What the path and area map needs from the form that opened it: the new-record form and the edit form both are one. */
interface ShapeHost {
  val mapRepository: MapRepository
  val online: StateFlow<Boolean>
  val mapCollectionId: String
  val shapeDrafts: ShapeDraftStore
  fun currentLocation(): Pair<Double, Double>?

  /** Where the person is now, with how loose it is judged to be; null with no (or an old) fix. */
  suspend fun here(): ShapeHere?
  fun question(id: String): FormQuestion?
  fun answerAt(path: String): JsonElement?

  /** The finished path or area: it becomes the answer, and the kept points are let go. */
  fun shapeDrawn(questionKey: String, answer: JsonElement?)
}

/**
 * The receiver's position for "Add my location". [requiredM] is set only when [accuracyM] is looser than what the
 * collection (or the person's stricter setting) asks for.
 */
data class ShapeHere(val lat: Double, val lon: Double, val accuracyM: Double?, val requiredM: Double?)

/**
 * Paths and areas being drawn, by question: kept by the form's view model so backing out of the map, a rotation or a call
 * does not lose the points ("Continue drawing"). Dropped when the person finishes the shape or the record is sent.
 */
class ShapeDraftStore {
  private val held = HashMap<String, List<LatLon>>()
  private val _keys = MutableStateFlow<Set<String>>(emptySet())
  val keys: StateFlow<Set<String>> get() = _keys

  fun get(questionKey: String): List<LatLon>? = held[questionKey]

  fun hold(questionKey: String, vertices: List<LatLon>?) {
    if (vertices == null) held.remove(questionKey) else held[questionKey] = vertices
    _keys.value = held.keys.toSet()
  }

  fun clear() {
    held.clear()
    _keys.value = emptySet()
  }
}
