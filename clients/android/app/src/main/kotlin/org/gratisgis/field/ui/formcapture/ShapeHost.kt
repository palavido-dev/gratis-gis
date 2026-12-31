// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put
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

  /** Records a path or area as the person walks it; it lives here so it keeps going when the screen does not. */
  val shapeWalker: org.gratisgis.field.feature.capture.ShapeWalker
  fun currentLocation(): Pair<Double, Double>?

  /** Where the person is now, with how loose it is judged to be; null with no (or an old) fix. */
  suspend fun here(): ShapeHere?
  fun question(id: String): FormQuestion?
  fun answerAt(path: String): JsonElement?

  /** The features to offer for a pick-a-feature question's [query], nearest [near] first (see [org.gratisgis.field.feature.capture.PickSource]). */
  suspend fun pickSearch(itemId: String, layerKey: String?, query: String, near: LatLon?): org.gratisgis.field.feature.capture.PickSource.Search =
    org.gratisgis.field.feature.capture.PickSource.search(mapRepository, mapCollectionId, itemId, layerKey, query, near, online.value)

  /**
   * The required pick-a-feature questions showing now whose layer is neither kept on this phone nor reachable (no signal), by
   * name, so the form can say so before anything is filled in.
   */
  suspend fun pickMissing(model: org.gratisgis.field.feature.forms.model.FormModel?, snapshot: org.gratisgis.field.feature.forms.FormSnapshot): List<String> {
    if (model == null) return emptyList()
    return org.gratisgis.field.feature.forms.WebOnlyQuestions.requiredPicks(model, snapshot).filter { need ->
      need.itemId == null ||
        !org.gratisgis.field.feature.capture.PickSource.reachable(mapRepository, mapCollectionId, need.itemId!!, need.layerKey, online.value)
    }.map { it.label }
  }

  /** The name of the feature a pick-a-feature [answer] points to, or null when this person cannot read it (or it is gone). */
  suspend fun pickName(answer: JsonElement?): String? {
    val pick = org.gratisgis.field.feature.capture.PickAnswer.read(answer) ?: return null
    return org.gratisgis.field.feature.capture.PickSource.nameOf(mapRepository, mapCollectionId, pick, online.value, pickNames, pickAccount)
  }

  /** Where the names of features picked from the portal are kept for offline use, and whose they are (null keeps none). */
  val pickNames: org.gratisgis.field.feature.capture.PickNames? get() = null
  val pickAccount: String? get() = null

  /** A feature was picked from the list: keep its name for a form opened offline later. */
  fun rememberPick(itemId: String, layerKey: String, featureId: String, name: String) {
    val names = pickNames ?: return
    val account = pickAccount ?: return
    names.remember(account, org.gratisgis.field.feature.capture.PickAnswer.Pick(itemId, layerKey, featureId), name)
  }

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
 *
 * With a [file] attached the points are also saved as they come (at most every few seconds, and at once on [flush]), so a
 * walk survives the app being killed: the form opened again offers "Continue drawing".
 */
class ShapeDraftStore(
  private val scope: CoroutineScope? = null,
  /** Told when the first drawing is kept, so a new record with nothing else in it yet can write its draft. */
  private val onFirstDraft: () -> Unit = {},
) {
  private val held = HashMap<String, List<LatLon>>()
  private val _keys = MutableStateFlow<Set<String>>(emptySet())
  val keys: StateFlow<Set<String>> get() = _keys

  /** Every kept drawing by question, so the map follows points added while it is open (a walk adds them). */
  private val _drafts = MutableStateFlow<Map<String, List<LatLon>>>(emptyMap())
  val drafts: StateFlow<Map<String, List<LatLon>>> get() = _drafts

  private var file: ShapeDraftFile? = null
  private var writer: Job? = null

  fun get(questionKey: String): List<LatLon>? = held[questionKey]

  fun hold(questionKey: String, vertices: List<LatLon>?) {
    val first = held.isEmpty()
    if (vertices == null) held.remove(questionKey) else held[questionKey] = vertices
    publish()
    save()
    if (first && vertices != null) onFirstDraft()
  }

  fun clear() = discard()

  /** Keep the drawings in [file] and bring back what an earlier run left there (it does not replace newer points). */
  fun attach(file: ShapeDraftFile) {
    if (this.file?.same(file) == true) return
    this.file = file
    val saved = runCatching { file.read() }.getOrDefault(emptyMap())
    var changed = false
    for ((k, v) in saved) if (k !in held) { held[k] = v; changed = true }
    if (changed) publish()
  }

  /** Write now (a walk stopped, the form is closing). */
  fun flush() {
    writer?.cancel()
    writer = null
    val f = file ?: return
    val snapshot = HashMap(held)
    runCatching { f.write(snapshot) }
  }

  /** Forget the saved copy for good: the record was sent or its draft deleted. */
  fun discard() {
    held.clear()
    publish()
    writer?.cancel()
    writer = null
    runCatching { file?.delete() }
  }

  private fun publish() {
    _keys.value = held.keys.toSet()
    _drafts.value = HashMap(held)
  }

  // A throttle: the first point after a quiet spell schedules a write, which saves whatever is held by then.
  private fun save() {
    val f = file ?: return
    val s = scope ?: return
    if (writer != null) return
    writer = s.launch {
      delay(SAVE_EVERY_MS)
      writer = null
      // The copy is taken here, on the thread that changes the points; only the writing is off it.
      val snapshot = HashMap(held)
      withContext(Dispatchers.IO) { runCatching { f.write(snapshot) } }
    }
  }

  private companion object {
    const val SAVE_EVERY_MS = 3_000L
  }
}

/**
 * Where one form's drawings are saved: a small file named for the form's draft (or the record being edited), owned by an
 * account so another account never sees it.
 */
class ShapeDraftFile(private val file: File, private val owner: () -> String?) {
  fun same(other: ShapeDraftFile): Boolean = file.path == other.file.path

  fun read(): Map<String, List<LatLon>> {
    val who = owner() ?: return emptyMap()
    if (!file.isFile) return emptyMap()
    val o = Json.parseToJsonElement(file.readText()) as? JsonObject ?: return emptyMap()
    if ((o["owner"] as? JsonPrimitive)?.contentOrNull != who) return emptyMap()
    val drafts = o["drafts"] as? JsonObject ?: return emptyMap()
    return drafts.mapNotNull { (key, value) ->
      val pts = (value as? JsonArray)?.mapNotNull { p ->
        val pair = p as? JsonArray ?: return@mapNotNull null
        val lat = (pair.getOrNull(0) as? JsonPrimitive)?.doubleOrNull ?: return@mapNotNull null
        val lon = (pair.getOrNull(1) as? JsonPrimitive)?.doubleOrNull ?: return@mapNotNull null
        LatLon(lat, lon)
      }
      if (pts.isNullOrEmpty()) null else key to pts
    }.toMap()
  }

  /** Saves [drafts], or removes the file when there are none. Written beside the file and moved over it. */
  fun write(drafts: Map<String, List<LatLon>>) {
    val who = owner()
    if (drafts.isEmpty() || who == null) {
      file.delete()
      return
    }
    file.parentFile?.mkdirs()
    val text = buildJsonObject {
      put("owner", who)
      put(
        "drafts",
        buildJsonObject {
          for ((k, v) in drafts) put(k, JsonArray(v.map { JsonArray(listOf(JsonPrimitive(it.lat), JsonPrimitive(it.lon))) }))
        },
      )
    }.toString()
    val tmp = File(file.parentFile, file.name + ".tmp")
    tmp.writeText(text)
    if (!tmp.renameTo(file)) {
      file.delete()
      tmp.renameTo(file)
    }
  }

  fun delete() {
    file.delete()
  }

  /** The owner of the saved drawings in [file], or null when it is not readable. */
  private fun ownerOf(): String? =
    runCatching { ((Json.parseToJsonElement(file.readText()) as? JsonObject)?.get("owner") as? JsonPrimitive)?.contentOrNull }.getOrNull()

  companion object {
    private const val KEEP_DAYS = 30L

    /** Removes every saved drawing in [dir] that belongs to [owner] (the account's data is cleared from the phone). */
    fun removeOwned(dir: File, owner: String) {
      dir.listFiles()?.forEach { f -> if (ShapeDraftFile(f) { owner }.ownerOf() == owner) f.delete() }
    }

    /** The file for [scopeId] under [dir]; names that are not safe are made so. Files left by forms that were never finished are pruned. */
    fun forScope(dir: File, scopeId: String, owner: () -> String?): ShapeDraftFile {
      runCatching {
        val cutoff = System.currentTimeMillis() - KEEP_DAYS * 24 * 60 * 60 * 1000
        dir.listFiles()?.forEach { if (it.lastModified() < cutoff) it.delete() }
      }
      return ShapeDraftFile(File(dir, scopeId.replace(Regex("[^A-Za-z0-9_-]"), "_") + ".json"), owner)
    }
  }
}

/** Keeps a walk going with the screen off: the same foreground service streaming capture uses. */
fun walkKeepAlive(app: android.app.Application): org.gratisgis.field.feature.capture.StreamKeepAlive =
  object : org.gratisgis.field.feature.capture.StreamKeepAlive {
    override fun start(): Boolean = org.gratisgis.field.device.gnss.StreamKeepAliveHost.start(app, "shape")

    override fun stop() = org.gratisgis.field.device.gnss.StreamKeepAliveHost.stop(app, "shape")
  }

/** The spacing the person chose for streaming capture, else the default; a walk follows it. */
fun walkPolicy(app: org.gratisgis.field.FieldApplication): org.gratisgis.field.feature.capture.StreamPolicy =
  app.settings.streamSpacing.load()?.let { org.gratisgis.field.feature.capture.StreamPolicy(distanceM = it.distanceM, intervalMs = it.intervalMs) }
    ?: org.gratisgis.field.feature.capture.StreamPolicy()
