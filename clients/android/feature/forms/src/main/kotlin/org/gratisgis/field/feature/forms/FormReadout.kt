// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.HotspotPoints
import org.gratisgis.field.feature.forms.model.QuestionKind

/** One line of a record read back: the question's label and its answer as text. */
data class ReadoutRow(
  val id: String,
  val label: String,
  val value: String,
  /** Files attached to a photo question; 0 for any other kind. */
  val photoCount: Int = 0,
  /** The files of an audio, file or signature answer, so each can be opened. */
  val files: List<ReadoutFile> = emptyList(),
)

/** One file in an answer: its name, and where its bytes are: still on this phone ([heldId]) or stored on the portal ([url]). */
data class ReadoutFile(val name: String, val heldId: String? = null, val url: String? = null) {
  val id: String get() = heldId?.let { "held:$it" } ?: "stored:$url"
}

/** Words the readout needs, supplied by the screen so they are translated. */
data class ReadoutWords(
  val yes: String,
  val no: String,
  val notSet: String,
  /** What a stored file with no name is called. */
  val unnamedFile: String = "File",
  /** An image hotspot's answer: how many points are placed, and how many the question allows. */
  val points: (Int, Int) -> String = { n, max -> "$n / $max" },
  /** A sketch's answer is a picture, so the readout says only that there is one. */
  val drawing: String = "Drawing",
  /** What stands for an answer that is a picture too big for this phone. */
  val tooLarge: String = "Too large for this phone",
  /** A path or area in words ("12 points, 124 m"), or null when the answer holds no shape this phone can read. */
  val shape: (type: String, answer: JsonElement) -> String? = { _, _ -> null },
  /** What stands for a path or area saved in a way this phone cannot read. */
  val shapeUnreadable: String = "Saved",
  val photos: (Int) -> String,
)

/**
 * The form read in read mode (design `1h`): each question the engine
 * says is visible, with the record's answer as text. Which questions
 * show is [states]' call (`form.state`); this only lays the answers out.
 */
object FormReadout {

  fun rows(
    questions: List<FormQuestion>,
    response: JsonObject,
    states: Map<String, QuestionState>,
    words: ReadoutWords,
    /** The name of each file still on this phone (a queued record's), by id, so an answer holding ids reads as names. */
    names: Map<String, String> = emptyMap(),
  ): List<ReadoutRow> = questions.flatMap { q -> rowsFor(q, response, states, words, names) }

  private fun rowsFor(
    q: FormQuestion,
    response: JsonObject,
    states: Map<String, QuestionState>,
    words: ReadoutWords,
    names: Map<String, String>,
  ): List<ReadoutRow> {
    if (states[q.id]?.visible == false) return emptyList()
    return when (q.kind) {
      QuestionKind.NOTE, QuestionKind.DIVIDER, QuestionKind.SKIPPED, QuestionKind.UNSUPPORTED, QuestionKind.IMAGE_DISPLAY -> emptyList()
      QuestionKind.GROUP -> q.children.flatMap { rowsFor(it, response, states, words, names) }
      QuestionKind.PHOTO -> {
        val n = photoCount(response[q.id])
        listOf(ReadoutRow(q.id, q.label, if (n == 0) words.notSet else words.photos(n), n))
      }
      QuestionKind.AUDIO, QuestionKind.VIDEO, QuestionKind.FILE, QuestionKind.SIGNATURE -> {
        val shown = fileNames(response[q.id], names, words.unnamedFile)
        listOf(ReadoutRow(q.id, q.label, if (shown.isEmpty()) words.notSet else shown.joinToString(", "), files = files(response[q.id], names, words.unnamedFile)))
      }
      else -> listOf(ReadoutRow(q.id, q.label, text(q, response[q.id], words)))
    }
  }

  /**
   * The file names an audio, file or signature answer holds: a stored file is a descriptor with a name; a file
   * still on this phone is an id, read through [names].
   */
  fun fileNames(answer: JsonElement?, names: Map<String, String>, unnamed: String = "File"): List<String> {
    val list = (answer as? JsonArray) ?: ((answer as? JsonPrimitive)?.takeIf { it.isString }?.content?.let {
      runCatching { kotlinx.serialization.json.Json.parseToJsonElement(it) as? JsonArray }.getOrNull()
    }) ?: return emptyList()
    return list.mapNotNull { item ->
      when (item) {
        is JsonObject -> (item["name"] as? JsonPrimitive)?.content ?: (item["fileName"] as? JsonPrimitive)?.content ?: unnamed
        is JsonPrimitive -> if (item.isString) names[item.content] else null
        else -> null
      }
    }
  }

  /** The same files as [fileNames], with where each one's bytes are, so a tap can open it. */
  fun files(answer: JsonElement?, names: Map<String, String>, unnamed: String = "File"): List<ReadoutFile> {
    val list = (answer as? JsonArray) ?: ((answer as? JsonPrimitive)?.takeIf { it.isString }?.content?.let {
      runCatching { kotlinx.serialization.json.Json.parseToJsonElement(it) as? JsonArray }.getOrNull()
    }) ?: return emptyList()
    return list.mapNotNull { item ->
      when (item) {
        is JsonObject -> {
          val url = (item["url"] as? JsonPrimitive)?.content?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
          ReadoutFile((item["name"] as? JsonPrimitive)?.content ?: (item["fileName"] as? JsonPrimitive)?.content ?: unnamed, url = url)
        }
        is JsonPrimitive -> if (item.isString) names[item.content]?.let { ReadoutFile(it, heldId = item.content) } else null
        else -> null
      }
    }
  }

  /** How many files an answer holds: descriptors, ids, or a JSON list as text. */
  fun photoCount(answer: JsonElement?): Int = when (answer) {
    is JsonArray -> answer.size
    else -> 0
  }

  private fun text(q: FormQuestion, answer: JsonElement?, words: ReadoutWords): String {
    if (answer == null || answer is JsonNull) return words.notSet
    if (org.gratisgis.field.core.engine.OversizedInline.isMarker(answer)) return words.tooLarge
    val shown = when (q.kind) {
      QuestionKind.BOOLEAN -> AnswerCodec.toBoolean(answer)?.let { if (it) words.yes else words.no }
        ?: AnswerCodec.toText(answer)
      QuestionKind.ACKNOWLEDGE -> if (AnswerCodec.toAcknowledged(answer)) words.yes else words.notSet
      QuestionKind.NAME -> AnswerCodec.toParts(answer).let { parts -> NAME_ORDER.mapNotNull { parts[it] }.joinToString(" ") }
      QuestionKind.ADDRESS -> AnswerCodec.toParts(answer).let { parts -> ADDRESS_ORDER.mapNotNull { parts[it] }.joinToString(", ") }
      QuestionKind.SELECT_ONE -> label(q, AnswerCodec.toText(answer))
      QuestionKind.MATRIX_SINGLE, QuestionKind.MATRIX_RATING, QuestionKind.MATRIX_MULTI, QuestionKind.MATRIX_DROPDOWN -> matrixText(q, answer)
      QuestionKind.IMAGE_HOTSPOT -> HotspotPoints.read(answer).let { if (it.isEmpty()) "" else words.points(it.size, HotspotPoints.limit(q)) }
      QuestionKind.GEOTRACE, QuestionKind.GEOSHAPE, QuestionKind.AREA_BUFFER, QuestionKind.ROUTE, QuestionKind.PICK_FEATURE -> words.shape(q.type, answer) ?: words.shapeUnreadable
      QuestionKind.SKETCH -> if ((answer as? JsonPrimitive)?.contentOrNull.isNullOrBlank()) "" else words.drawing
      QuestionKind.IMAGE_CHOICE ->
        if (q.multi) AnswerCodec.toChoices(answer).joinToString(", ") { label(q, it) } else label(q, AnswerCodec.toText(answer))
      QuestionKind.SELECT_MANY, QuestionKind.RANKING -> AnswerCodec.toChoices(answer).joinToString(", ") { label(q, it) }
        .ifEmpty { AnswerCodec.toText(answer) }
      else -> if (answer is JsonPrimitive || answer is JsonArray) AnswerCodec.toText(answer) else answer.toString()
    }
    return shown.ifBlank { words.notSet }
  }

  /** A grid answer as "Row: choice" lines, in the form's own row order, then rows the form no longer has by their id. */
  private fun matrixText(q: FormQuestion, answer: JsonElement): String {
    val stored = AnswerCodec.toRows(answer)
    val known = q.rows.map { it.id }.toSet()
    val ordered = q.rows.map { it.id to it.label } + stored.keys.filter { it !in known }.sorted().map { it to it }
    return ordered.mapNotNull { (id, rowLabel) ->
      val shown = when (val cell = stored[id]) {
        is JsonPrimitive -> if (q.kind == QuestionKind.MATRIX_SINGLE) q.columns.firstOrNull { it.value == cell.content }?.label ?: cell.content else cell.content
        // Several choices: the column labels in the order they were chosen.
        is JsonArray -> cell.mapNotNull { (it as? JsonPrimitive)?.content }.joinToString(", ") { v -> q.columns.firstOrNull { it.value == v }?.label ?: v }
        // A dropdown per column: "Column: choice" for each column that has one, in the form's column order, then others by value.
        is kotlinx.serialization.json.JsonObject -> {
          val colsKnown = q.columns.map { it.value }.toSet()
          val ordered = q.columns.map { it.value } + cell.keys.filter { it !in colsKnown }.sorted()
          ordered.mapNotNull { cv ->
            val chosen = (cell[cv] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() } ?: return@mapNotNull null
            val col = q.columns.firstOrNull { it.value == cv }
            "${col?.label ?: cv}: ${col?.choices?.firstOrNull { it.value == chosen }?.label ?: chosen}"
          }.joinToString("; ")
        }
        else -> return@mapNotNull null
      }
      if (shown.isEmpty()) null else "$rowLabel: $shown"
    }.joinToString("\n")
  }

  /** The parts of a name and of an address in the order a person reads them, as the web lays them out. */
  internal val NAME_ORDER = listOf("prefix", "first", "middle", "last", "suffix")
  internal val ADDRESS_ORDER = listOf("street1", "street2", "city", "region", "postal", "country")

  private fun label(q: FormQuestion, value: String): String =
    q.choices.firstOrNull { it.value == value }?.label ?: value
}
