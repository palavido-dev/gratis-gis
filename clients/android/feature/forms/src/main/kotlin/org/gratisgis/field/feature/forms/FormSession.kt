// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.put
import org.gratisgis.field.core.engine.PendingFiles
import org.gratisgis.field.feature.forms.model.EntryIds
import org.gratisgis.field.feature.forms.model.FormChoice
import org.gratisgis.field.feature.forms.model.FormModel
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind
import org.gratisgis.field.feature.forms.model.ResponsePath

/** Everything the screen draws, as one value. */
data class FormSnapshot(
  val response: JsonObject = JsonObject(emptyMap()),
  /** Text as typed in number boxes, so "1." survives until it is a number. Keyed by answer path. */
  val raw: Map<String, String> = emptyMap(),
  val states: Map<String, QuestionState> = emptyMap(),
  /** Validation messages by question path; shown once a submit was tried. */
  val errors: Map<String, String> = emptyMap(),
  val submitAttempted: Boolean = false,
  /**
   * A stable id for each entry of each repeating group, by group path (see [EntryIds]). Never part of [response]:
   * nothing the engine, a check, a comparison or a send reads contains them.
   */
  val entryIds: Map<String, List<String>> = emptyMap(),
  /**
   * The token of the family these [entryIds] belong to (see [EntryIds.newLineage]). A form that opens with no usable
   * stored ids makes a new one; ids read from storage keep theirs. Empty only on a snapshot that was never opened.
   */
  val entryLineage: String = "",
)

sealed interface SubmitOutcome {
  /** The form did not validate; [snapshot] carries the messages. */
  data class Invalid(val snapshot: FormSnapshot) : SubmitOutcome

  /**
   * [properties] is the engine's `pruneHidden` result without the
   * answers kept as files (photos, signatures, audio, files). Those
   * travel as attachments, not as a column, so they are returned apart
   * in [blobs] (question id to blob ids).
   */
  data class Valid(
    val snapshot: FormSnapshot,
    val properties: JsonObject,
    val blobs: Map<String, List<String>>,
  ) : SubmitOutcome
}

/** A kept file's name, type and size as the device holds it. */
data class BlobFacts(val fileName: String, val mimeType: String, val sizeBytes: Long)

/**
 * One open form: the cached schema, the engine, and the operations the
 * screen needs. Immutable snapshots in, snapshots out, so the view
 * model owns the only mutable state.
 */
class FormSession(
  schema: JsonObject,
  private val engine: FormEngine,
  private val keepGeometryQuestion: Boolean = false,
) {

  private var current: JsonObject = schema

  /**
   * The answers the record holds, for a record being edited. A path or area that is exactly the stored one is not held to
   * the shape rules again (see [withoutUnchangedShapes]), so a record whose stored shape the form would no longer accept
   * can still be saved with other changes.
   */
  @Volatile
  var stored: JsonObject? = null

  /** The schema the engine evaluates: the map supplies the geometry, so
   *  the form's own location question is removed, as the web field app
   *  does (`withoutMapGeometryQuestion`). With [keepGeometryQuestion] (a record added from a form with no
   *  map) the question stays: it is how the person places the record. */
  @Volatile
  var engineSchema: JsonObject =
    if (keepGeometryQuestion) schema else FormModelParser.withoutQuestion(schema, geometryQuestionId(schema))
    private set

  @Volatile
  var model: FormModel =
    if (keepGeometryQuestion) FormModelParser.parse(schema, withoutQuestionId = null)
    else FormModelParser.parse(schema)
    private set

  /** The pick lists the form still refers to that have no choices in it yet (the phone did not hold them). */
  fun pendingPickListIds(): Set<String> = org.gratisgis.field.feature.forms.model.PickListResolver.referencedIds(current)

  /** The snapshot run through the engine again, for a screen that changed the form under it. */
  suspend fun recalculate(snap: FormSnapshot): FormSnapshot = refresh(snap)

  /**
   * Put in the choices of pick lists that arrived after the form opened. Questions that already have choices are left
   * alone, so the answers so far and the file questions stay as they are. The caller refreshes the snapshot.
   */
  fun fillPickLists(lists: Map<String, List<FormChoice>>) {
    if (lists.isEmpty()) return
    val filled = org.gratisgis.field.feature.forms.model.PickListResolver.resolve(current, lists)
    current = filled
    engineSchema = if (keepGeometryQuestion) filled else FormModelParser.withoutQuestion(filled, geometryQuestionId(filled))
    model = if (keepGeometryQuestion) FormModelParser.parse(filled, withoutQuestionId = null) else FormModelParser.parse(filled)
  }

  /**
   * The ids of the questions whose answer is files kept on the device
   * (photo, signature, audio, file): their answers are blob ids. Only
   * top-level and plain-group questions are listed here; those inside a
   * repeating group's entries have a path of their own, see [blobSlots].
   */
  val blobIds: List<String> = collect(model.questions) { it.kind in BLOB_KINDS }

  /** One place a file answer can sit: the answer path, the key its files are stored under, and the question. */
  data class BlobSlot(val path: String, val question: FormQuestion)

  /**
   * Every place in [response] where a file question is answered, including each entry of a repeating group.
   */
  fun blobSlots(response: JsonObject): List<BlobSlot> {
    val out = ArrayList<BlobSlot>()
    fun walk(qs: List<FormQuestion>, node: JsonObject, prefix: String) {
      for (q in qs) {
        when (q.kind) {
          in BLOB_KINDS -> out += BlobSlot(prefix + q.id, q)
          QuestionKind.GROUP -> walk(q.children, node, prefix)
          QuestionKind.REPEAT -> (node[q.id] as? JsonArray)?.forEachIndexed { i, el ->
            (el as? JsonObject)?.let { walk(q.children, it, "$prefix${q.id}[$i].") }
          }
          else -> Unit
        }
      }
    }
    walk(model.questions, response, "")
    return out
  }

  /** The photo questions among [blobIds], for a screen that only handles photos (editing an existing feature). */
  val photoIds: List<String> = collect(model.questions) { it.kind == QuestionKind.PHOTO }

  /** Blob questions whose engine check needs an attachment object, not an id. */
  private val standInIds: Set<String> =
    collect(model.questions) { it.kind == QuestionKind.SIGNATURE || it.kind == QuestionKind.AUDIO || it.kind == QuestionKind.VIDEO || it.kind == QuestionKind.FILE }.toSet()

  /**
   * What the device knows about each attached file, by blob id: its real
   * type and size. The engine checks a question's `maxBytes` and file
   * types against these, so they must be current before a validate.
   */
  @Volatile
  var blobFacts: Map<String, BlobFacts> = emptyMap()

  /**
   * Start from [initial] (a restored draft, a record being edited, or empty). A file of an entry that a waiting write
   * names with a placeholder is the plain id of the file on the phone here, so it shows and can be removed.
   */
  suspend fun open(initial: JsonObject, entryIds: Map<String, List<String>> = emptyMap(), lineage: String? = null): FormSnapshot {
    val response = PendingFiles.toIds(initial)
    // Stored ids keep their token only if they are all still good: when opening has to replace a missing, empty or repeated
    // id, or the stored ids do not match the entries, the old ids cannot be trusted and this is a new family.
    val kept = lineage?.takeIf { entryIds.isNotEmpty() && entryIdsFor(response, entryIds) == entryIds }
    return refresh(FormSnapshot(response = response, entryIds = entryIds, entryLineage = kept ?: EntryIds.newLineage()))
  }

  /**
   * The ids of the entries of every repeating group in [response], fitted to the entries there are: an id that is text and
   * not repeated in its group is kept, a missing, empty or repeated one is replaced, and no entry is moved.
   */
  fun entryIdsFor(response: JsonObject, given: Map<String, List<String>>): Map<String, List<String>> {
    val out = LinkedHashMap<String, List<String>>()
    fun walk(qs: List<FormQuestion>, node: JsonObject, prefix: String) {
      for (q in qs) {
        when (q.kind) {
          QuestionKind.GROUP -> walk(q.children, node, prefix)
          QuestionKind.REPEAT -> {
            val entries = node[q.id] as? JsonArray ?: continue
            val path = "$prefix${q.id}"
            if (entries.isNotEmpty()) out[path] = EntryIds.fit(given[path], entries.size)
            entries.forEachIndexed { i, el -> (el as? JsonObject)?.let { walk(q.children, it, "$path[$i].") } }
          }
          else -> Unit
        }
      }
    }
    walk(model.questions, response, "")
    return out
  }

  /**
   * Store one answer (null clears it), then let the engine recalculate.
   * [path] is the question id, or `group[1].child` for an answer inside
   * a repeating group's entry.
   */
  suspend fun set(snap: FormSnapshot, path: String, value: JsonElement?, rawText: String? = null): FormSnapshot {
    val next = ResponsePath.set(snap.response, path, value)
    val raw = when {
      rawText == null -> snap.raw - path
      else -> snap.raw + (path to rawText)
    }
    return refresh(snap.copy(response = next, raw = raw))
  }

  /** Add an empty entry to the repeating group at [groupPath]. */
  suspend fun addEntry(snap: FormSnapshot, groupPath: String): FormSnapshot =
    refresh(snap.copy(response = ResponsePath.addEntry(snap.response, groupPath)))

  /** The files held by entry [index] of the group at [groupPath] (and any group inside it), for deleting with the entry. */
  fun entryBlobIds(response: JsonObject, groupPath: String, index: Int): List<String> {
    val prefix = "$groupPath[$index]."
    return blobSlots(response).filter { it.path.startsWith(prefix) }.flatMap { slot ->
      (ResponsePath.get(response, slot.path) as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
    }
  }

  /**
   * [to] with the answers to file questions inside entries put back from [from], for a result that was rebuilt by
   * rules or pruning (which keep only what they know): a file an entry holds, stored or still on the phone, stays.
   */
  fun keepEntryFiles(from: JsonObject, to: JsonObject): JsonObject {
    var out = to
    for (slot in blobSlots(from).filter { it.path.contains('[') }) {
      val v = ResponsePath.get(from, slot.path)
      if (v != null && ResponsePath.get(out, slot.path) != v) out = ResponsePath.set(out, slot.path, v)
    }
    return out
  }

  /** Remove entry [index] of the repeating group at [groupPath]; later entries move up. */
  suspend fun removeEntry(snap: FormSnapshot, groupPath: String, index: Int): FormSnapshot {
    val next = ResponsePath.removeEntry(snap.response, groupPath, index)
    // Typed text is kept by path, and the paths after the removed entry now name other answers.
    val raw = snap.raw.filterKeys { !it.startsWith("$groupPath[") }
    // The removed entry's id goes with it, and the ids of groups inside the entries after it move down with them.
    return refresh(snap.copy(response = next, raw = raw, entryIds = EntryIds.afterRemove(snap.entryIds, groupPath, index)))
  }

  private suspend fun refresh(snap: FormSnapshot): FormSnapshot {
    val calculated = engine.applyCalculations(engineSchema, snap.response)
    val states = engine.state(engineSchema, calculated).associateBy { it.path }
    // Once the respondent has tried to submit, messages follow edits.
    val errors = if (snap.submitAttempted) {
      validateAnswers(calculated).toMessages()
    } else {
      snap.errors
    }
    return snap.copy(response = calculated, states = states, errors = errors, entryIds = entryIdsFor(calculated, snap.entryIds))
  }

  private suspend fun validateAnswers(response: JsonObject): List<ValidationIssue> =
    withoutUnchangedShapes(engine.validate(engineSchema, engineView(response)), response)

  /**
   * [issues] without those for a path or area equal to the one the record already holds. An answer that is missing is
   * never "unchanged", so a required path or area still has to be there.
   */
  internal fun withoutUnchangedShapes(issues: List<ValidationIssue>, response: JsonObject): List<ValidationIssue> {
    val before = stored ?: return issues
    return issues.filterNot { issue ->
      // "Required" is never an unchanged-shape error: an answer that counts as empty still has to be given.
      if (issue.message == REQUIRED_MESSAGE) return@filterNot false
      val leaf = issue.path.substringAfterLast('.').substringBefore('[')
      // The type, not the kind: an area buffer is held to the same rule even on a phone that cannot draw one yet.
      val type = model.find(leaf)?.type
      if (type != "geotrace" && type != "geoshape" && type != "area-buffer" && type != "route" && type != "pick-feature") return@filterNot false
      val now = ResponsePath.get(response, issue.path)
      now != null && now !is kotlinx.serialization.json.JsonNull && now == ResponsePath.get(before, issue.path)
    }
  }

  suspend fun submit(snap: FormSnapshot): SubmitOutcome {
    val settled = refresh(snap.copy(submitAttempted = false))
    val issues = validateAnswers(settled.response)
    if (issues.isNotEmpty()) {
      return SubmitOutcome.Invalid(settled.copy(submitAttempted = true, errors = issues.toMessages()))
    }
    val pruned = engine.pruneHidden(engineSchema, settled.response)
    val slots = blobSlots(pruned)
    val blobs = slots.mapNotNull { slot ->
      val ids = (ResponsePath.get(pruned, slot.path) as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
      if (ids.isEmpty()) null else slot.path to ids
    }.toMap()
    // The files travel as attachments, not as an answer: out of the record, in an entry as at the top.
    var properties = JsonObject(pruned.filterKeys { it !in blobIds })
    // In an entry the files the record already holds stay as they are, and each file still on the phone is named by a
    // placeholder where the person left it. The file is uploaded at send and the placeholder becomes its descriptor.
    for (slot in slots) if (slot.path.contains('[')) {
      val items = (ResponsePath.get(pruned, slot.path) as? JsonArray).orEmpty()
      val stored = items.filterIsInstance<JsonObject>()
      val held = items.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.map(PendingFiles::placeholder)
      properties = ResponsePath.set(properties, slot.path, if (stored.isEmpty() && held.isEmpty()) null else JsonArray(stored + held))
    }
    return SubmitOutcome.Valid(settled.copy(submitAttempted = true, errors = emptyMap()), properties, blobs)
  }

  /**
   * The response as the engine's `form.validate` reads it. A signature,
   * audio or file answer is a list of attachment objects there, and on
   * the phone it is the ids of files not uploaded yet, so each id is
   * shown as an attachment whose address is the private storage route.
   * The engine still makes every call: this only gives it the shape it
   * checks. The stand-ins are never saved.
   */
  private fun engineView(response: JsonObject): JsonObject {
    if (standInIds.isEmpty()) return response
    var out = response
    for (slot in blobSlots(out)) {
      val kind = slot.question.kind
      if (kind != QuestionKind.SIGNATURE && kind != QuestionKind.AUDIO && kind != QuestionKind.VIDEO && kind != QuestionKind.FILE) continue
      val v = ResponsePath.get(out, slot.path) ?: continue
      out = ResponsePath.set(
        out, slot.path,
        JsonArray(
          answerItems(v).map { id ->
            // A file the record already holds is its own descriptor.
            if (id is JsonObject) return@map id
            val text = (id as? JsonPrimitive)?.contentOrNull.orEmpty()
            val facts = blobFacts[text]
            buildJsonObject {
              put("name", facts?.fileName ?: text)
              put("mimeType", facts?.mimeType ?: "application/octet-stream")
              put("sizeBytes", facts?.sizeBytes ?: 0L)
              put("url", "/api/portal/storage/pending/$text")
            }
          },
        ),
      )
    }
    return out
  }

  /**
   * The items of a file answer. An old record may hold a signature as one bare string (not a list), which
   * still counts as one answer, so a required signature question on it is not reported empty.
   */
  private fun answerItems(v: JsonElement): List<JsonElement> = when {
    v is JsonArray -> v
    v is JsonPrimitive && v.isString && v.content.isNotBlank() -> listOf(v)
    else -> emptyList()
  }

  private fun List<ValidationIssue>.toMessages(): Map<String, String> =
    groupBy({ it.path }, { it.message }).mapValues { (_, v) -> v.joinToString(" ") }

  /** The ids of [qs] that [pick] takes, through plain groups; a repeating group's entries are not walked. */
  private fun collect(qs: List<FormQuestion>, pick: (FormQuestion) -> Boolean): List<String> =
    qs.flatMap { q ->
      (if (pick(q)) listOf(q.id) else emptyList()) + (if (q.kind == QuestionKind.REPEAT) emptyList() else collect(q.children, pick))
    }

  private fun geometryQuestionId(schema: JsonObject): String? =
    (schema["geometryQuestionId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

  private companion object {
    /** The engine's message for a required question left empty. Must stay in step with packages/form-schema `REQUIRED_MESSAGE`; the issues are filtered before they are translated. */
    const val REQUIRED_MESSAGE = "This field is required."
    val BLOB_KINDS = setOf(QuestionKind.PHOTO, QuestionKind.SIGNATURE, QuestionKind.AUDIO, QuestionKind.VIDEO, QuestionKind.FILE)
  }
}
