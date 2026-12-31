// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull

/** How the renderer draws a question. Only what to draw; whether it is
 *  visible, required or valid is the engine's call. */
enum class QuestionKind {
  TEXT,
  MULTILINE,
  EMAIL,
  URL,
  PHONE,
  NUMBER,
  INTEGER,
  BOOLEAN,
  SELECT_ONE,
  SELECT_MANY,
  DATE,
  TIME,
  DATETIME,
  NOTE,
  DIVIDER,
  CALCULATED,
  PHOTO,
  GROUP,

  /** A group the person adds entries to: each entry is an object of the children. */
  REPEAT,
  SIGNATURE,
  GEOPOINT,

  /** A path drawn on a map; the answer is a GeoJSON LineString. */
  GEOTRACE,

  /** An area drawn on a map; the answer is a GeoJSON Polygon with one ring. */
  GEOSHAPE,

  /** An area around one point: the answer is the point and a distance (the portal draws the polygon). */
  AREA_BUFFER,

  /** Numbered stops and a way of travelling; the portal draws the road between them after the record is sent. */
  ROUTE,

  /** A feature of another layer; the answer is a reference to it (item, layer, feature id). */
  PICK_FEATURE,
  BARCODE,
  AUDIO,
  VIDEO,
  FILE,

  /** Choices put in order, best first; the answer is the picked choices' values in that order. */
  RANKING,

  /** A grid with one choice per row: the answer is an object of row id to the chosen column's value. */
  MATRIX_SINGLE,

  /** A grid with several choices per row: the answer is an object of row id to the list of chosen column values. */
  MATRIX_MULTI,

  /** A grid with a dropdown for each column of each row: the answer is row id to (column value to chosen value). */
  MATRIX_DROPDOWN,

  /** A grid with one rating per row (stars, hearts or thumbs): the answer is an object of row id to a whole number. */
  MATRIX_RATING,

  /** A range slider: a number between the author's min and max, in steps. */
  SLIDER,

  /** A row of stars, hearts or thumbs; the answer is how many are lit. */
  RATING,

  /** A single row of numbered points with a label at each end. */
  LIKERT,

  /** Net Promoter Score: 0 to 10. */
  NPS,

  /** Long-form text and a required "I agree" box; the answer carries when it was ticked. */
  ACKNOWLEDGE,

  /** A person's name in parts (first, middle, last, prefix, suffix). */
  NAME,

  /** A postal address in parts (street, city, region, postal code, country). */
  ADDRESS,

  /** Choices drawn as pictures with their labels; the answer is the chosen value, or a list of values when `multi`. */
  IMAGE_CHOICE,

  /** A picture with an optional caption. No answer. */
  IMAGE_DISPLAY,

  /** Points placed on a picture; the answer is a list of {x, y} fractions of the picture's width and height. */
  IMAGE_HOTSPOT,

  /** A drawing, optionally over a picture; the answer is one picture as a data URL (see [SketchBudget]). */
  SKETCH,

  /** A page break (form mode). Not drawn; it splits [FormModel.pages]. */
  PAGE,

  /** A question type this release cannot capture: shown as a read-only
   *  "Fill this question on the web" row. */
  UNSUPPORTED,

  /** Never drawn: hidden values. */
  SKIPPED,
}

data class FormChoice(
  val value: String,
  val label: String,
  /** An image choice's picture address as the author wrote it, and its alternate text. */
  val imageUrl: String? = null,
  val alt: String? = null,
)

/** A row of a grid question; the id is the key in the answer, so the label can change. */
data class MatrixRow(val id: String, val label: String)

/** A column of a single-choice grid; the value is what the answer holds. */
data class MatrixColumn(val value: String, val label: String, val choices: List<FormChoice> = emptyList())

data class FormQuestion(
  val id: String,
  val type: String,
  val kind: QuestionKind,
  val label: String,
  val hint: String?,
  val placeholder: String?,
  val choices: List<FormChoice> = emptyList(),
  /** Select-one drawn as a dropdown rather than radio buttons. */
  val dropdown: Boolean = false,
  val children: List<FormQuestion> = emptyList(),
  /** A repeating group. */
  val repeat: Boolean = false,
  /** Declared attachment cap on a photo, audio or file question, if any. */
  val maxCount: Int? = null,
  /** Declared entry limits on a repeating group. */
  val minEntries: Int? = null,
  val maxEntries: Int? = null,
  /** The label of the repeating group's add button, when the author wrote one. */
  val addLabel: String? = null,
  /** The `accept` filter of a file question, as the author wrote it (a MIME type or extension list). */
  val accept: String? = null,
  /** Declared clip length cap on an audio question, in seconds. */
  val maxDurationSec: Int? = null,
  /** Declared bounds of a number or integer question, when the author set them. */
  val min: Double? = null,
  val max: Double? = null,
  /** Declared byte cap on an attachment question. */
  val maxBytes: Long? = null,
  /** The author's chosen pick list, resolved at runtime. Null when the choices are inline. */
  val pickListId: String? = null,
  /** A ranking's cap on how many choices can be ranked; null means all of them. */
  val maxRanked: Int? = null,
  /** A grid's rows and (single-choice grids) columns, and whether every row must be answered. */
  val rows: List<MatrixRow> = emptyList(),
  val columns: List<MatrixColumn> = emptyList(),
  val perRowRequired: Boolean = false,
  /** A several-choices grid's bounds on how many columns a row may have chosen. */
  val perRowMin: Int? = null,
  val perRowMax: Int? = null,
  /** An image choice's multiple selection, and its bounds on how many may be picked. */
  val multi: Boolean = false,
  val minSelected: Int? = null,
  val maxSelected: Int? = null,
  /** An image display's picture address as the author wrote it, and its alternate text (its caption is [caption]). */
  val imageUrl: String? = null,
  val alt: String? = null,
  /** An image hotspot's cap on how many points may be placed; null reads as 1. */
  val maxPoints: Int? = null,
  /** A sketch's width over height (null reads as 16 to 9) and the picture behind it, as the author wrote them. */
  val aspectRatio: Double? = null,
  val backgroundImageUrl: String? = null,
  /** The barcode formats a barcode question accepts, by the schema's names; empty accepts any. */
  val formats: List<String> = emptyList(),
  /** An area buffer's starting distance, its widest distance and whether the person may change it, in metres. */
  val defaultDistanceMeters: Double? = null,
  val maxDistanceMeters: Double? = null,
  val lockDistance: Boolean = false,
  /** A route's fewest and most stops, its starting way of travelling and the ways offered (empty offers all). */
  val minWaypoints: Int? = null,
  val maxWaypoints: Int? = null,
  val routeProfile: String? = null,
  val routeProfiles: List<String> = emptyList(),
  /** A pick-a-feature question's source: the data layer item, and its sublayer (null reads as the first). */
  val sourceItemId: String? = null,
  val sourceLayerKey: String? = null,
  /** How a location question is taken, as the author set it: auto, gps, map or manual (null reads as auto). */
  val capture: String? = null,
  /** The question has a `calculate` expression, so the engine fills it and a person does not. */
  val calculated: Boolean = false,
  /** A slider's step; null reads as 1. */
  val step: Double? = null,
  /** A likert question's number of points; null reads as 5. */
  val points: Int? = null,
  /** A rating's icon: star, heart or thumb (null reads as star). */
  val shape: String? = null,
  /** The words at the left end, the middle and the right end of a likert scale. */
  val leftLabel: String? = null,
  val centerLabel: String? = null,
  val rightLabel: String? = null,
  /** The line an NPS question shows above its scale. */
  val caption: String? = null,
  /** The text an acknowledge question shows above its box, and the words beside the box (null reads as the default). */
  val body: String? = null,
  val agreeLabel: String? = null,
  /** The parts a name or address question asks for, in the schema's names; empty reads as the web's default set. */
  val components: List<String> = emptyList(),
)

/** One screen of a form in form mode: a title and the questions up to the next page break. */
data class FormPage(val title: String, val questions: List<FormQuestion>)

data class FormModel(
  val title: String,
  /** Every question in order, page breaks included (kind [QuestionKind.PAGE]). */
  val questions: List<FormQuestion>,
) {
  /**
   * The form split at its page breaks. One page means no breaks: the
   * form is drawn as a single scroll, as in map mode. Content before
   * the first break forms a first page with the form's own title.
   */
  val pages: List<FormPage> by lazy {
    val out = mutableListOf<FormPage>()
    var title = this.title
    var current = mutableListOf<FormQuestion>()
    for (q in questions) {
      if (q.kind == QuestionKind.PAGE) {
        if (current.isNotEmpty() || out.isNotEmpty()) out += FormPage(title, current)
        title = q.label
        current = mutableListOf()
      } else {
        current += q
      }
    }
    if (current.isNotEmpty() || out.isEmpty()) out += FormPage(title, current)
    out
  }

  /** True when the form has page breaks and is drawn one page at a time. */
  val paged: Boolean get() = pages.size > 1

  /** The question with [id], wherever it sits in the groups. */
  fun find(id: String): FormQuestion? = search(questions, id)

  /**
   * How many photos the photo question at [path] may hold (an author's `maxCount`, one when
   * unset, as in the web runtime), or null when [path] is not a photo question (the layer's own
   * attachments, for one), which has no cap.
   */
  fun photoCap(path: String): Int? {
    val q = find(path.substringAfterLast('.').substringBefore('[')) ?: return null
    // A video holds its author's maxCount too (one when unset, as the web form does), so a retake replaces the clip.
    return if (q.kind == QuestionKind.PHOTO || q.kind == QuestionKind.VIDEO) (q.maxCount ?: 1).coerceAtLeast(1) else null
  }

  /**
   * How many recordings or files the audio or file question at [path] may hold: its author's `maxCount`, or null for no
   * cap. The portal refuses a record over an explicit `maxCount` and imposes none when it is unset, so no default is
   * invented here (a photo question is different: it defaults to one, as the web form does).
   */
  fun fileCap(path: String): Int? {
    val q = find(path.substringAfterLast('.').substringBefore('[')) ?: return null
    return if (q.kind == QuestionKind.AUDIO || q.kind == QuestionKind.FILE) q.maxCount?.coerceAtLeast(1) else null
  }

  private fun search(list: List<FormQuestion>, id: String): FormQuestion? {
    for (q in list) {
      if (q.id == id) return q
      search(q.children, id)?.let { return it }
    }
    return null
  }
}

/**
 * Reads the questions out of a cached `FormSchema` (see
 * `packages/form-schema`). Pure data extraction: it keeps what a
 * renderer needs to draw a control and nothing the engine decides.
 */
object FormModelParser {

  fun parse(
    schema: JsonObject,
    withoutQuestionId: String? = schema.str("geometryQuestionId"),
  ): FormModel =
    FormModel(
      title = schema.str("title").orEmpty(),
      questions = parseList(schema["questions"], withoutQuestionId, insideRepeat = false),
    )

  private fun parseList(el: JsonElement?, skipId: String?, insideRepeat: Boolean): List<FormQuestion> {
    val arr = el as? JsonArray ?: return emptyList()
    return arr.mapNotNull { (it as? JsonObject)?.let { q -> parseQuestion(q, skipId, insideRepeat) } }
  }

  private fun parseQuestion(q: JsonObject, skipId: String?, insideRepeat: Boolean): FormQuestion? {
    val id = q.str("id") ?: return null
    // The map supplies the geometry in the field app; the form's own
    // location question would be a second, required way to say it.
    if (id == skipId) return null
    val type = q.str("type") ?: return null
    val choices = (q["choices"] as? JsonArray).orEmpty().mapNotNull { c ->
      val o = c as? JsonObject ?: return@mapNotNull null
      val v = o.str("value") ?: return@mapNotNull null
      FormChoice(v, o.str("label") ?: v, imageUrl = o.str("imageUrl"), alt = o.str("alt"))
    }
    val repeat = q["repeat"].let { it != null && it !is kotlinx.serialization.json.JsonNull && !(it is JsonPrimitive && it.contentOrNull == "false") }
    // A pick list's entries are put into `choices` before the form is
    // parsed (see PickListResolver). Choices still empty here means the
    // list is not on this device, and the question stays a web row.
    val calculated = q["calculate"].let { it != null && it !is kotlinx.serialization.json.JsonNull }
    // A grid's rows and columns are inline in the form. The web reads no pick list for its rows (rowsPickListId is in the schema
    // but the web runtime never uses it), so the phone does not either.
    val rows = (q["rows"] as? JsonArray).orEmpty().mapNotNull { r ->
      val o = r as? JsonObject ?: return@mapNotNull null
      val rid = o.str("id") ?: return@mapNotNull null
      MatrixRow(rid, o.str("label") ?: rid)
    }
    val columns = (q["columns"] as? JsonArray).orEmpty().mapNotNull { c ->
      val o = c as? JsonObject ?: return@mapNotNull null
      val v = o.str("value") ?: return@mapNotNull null
      val colChoices = (o["choices"] as? JsonArray).orEmpty().mapNotNull { ch ->
        val co = ch as? JsonObject ?: return@mapNotNull null
        val cv = co.str("value") ?: return@mapNotNull null
        FormChoice(cv, co.str("label") ?: cv)
      }
      MatrixColumn(v, o.str("label") ?: v, colChoices)
    }
    val kind = kindOf(type, repeat, choices.isNotEmpty(), calculated, insideRepeat, hasGrid = rows.isNotEmpty() && (type == "matrix-rating" || columns.isNotEmpty()))
    val repeatObj = q["repeat"] as? JsonObject
    return FormQuestion(
      id = id,
      type = type,
      kind = kind,
      label = q.str("label") ?: id,
      hint = q.str("hint"),
      placeholder = q.str("placeholder"),
      choices = choices,
      dropdown = q.str("appearance") == "dropdown",
      children = if (type == "group") parseList(q["children"], skipId, insideRepeat || repeat) else emptyList(),
      repeat = type == "group" && repeat,
      maxCount = (q["maxCount"] as? JsonPrimitive)?.intOrNull,
      minEntries = (repeatObj?.get("min") as? JsonPrimitive)?.intOrNull,
      maxEntries = (repeatObj?.get("max") as? JsonPrimitive)?.intOrNull,
      addLabel = repeatObj?.str("addLabel"),
      accept = q.str("accept"),
      capture = q.str("capture"),
      defaultDistanceMeters = (q["defaultDistanceMeters"] as? JsonPrimitive)?.doubleOrNull,
      maxDistanceMeters = (q["maxDistanceMeters"] as? JsonPrimitive)?.doubleOrNull,
      lockDistance = (q["lockDistance"] as? JsonPrimitive)?.booleanOrNull == true,
      minWaypoints = (q["minWaypoints"] as? JsonPrimitive)?.intOrNull,
      maxWaypoints = (q["maxWaypoints"] as? JsonPrimitive)?.intOrNull,
      routeProfile = q.str("profile"),
      routeProfiles = (q["profiles"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.contentOrNull } ?: emptyList(),
      sourceItemId = q.str("sourceItemId")?.takeIf { it.isNotBlank() },
      sourceLayerKey = q.str("sourceLayerKey")?.takeIf { it.isNotBlank() },
      maxDurationSec = (q["maxDurationSec"] as? JsonPrimitive)?.intOrNull,
      maxBytes = (q["maxBytes"] as? JsonPrimitive)?.longOrNull,
      min = (q["min"] as? JsonPrimitive)?.doubleOrNull,
      max = (q["max"] as? JsonPrimitive)?.doubleOrNull,
      pickListId = q.str("pickListId"),
      maxRanked = (q["maxRanked"] as? JsonPrimitive)?.intOrNull,
      rows = rows,
      columns = columns,
      perRowMin = (q["perRowMinSelected"] as? JsonPrimitive)?.intOrNull,
      perRowMax = (q["perRowMaxSelected"] as? JsonPrimitive)?.intOrNull,
      perRowRequired = (q["perRowRequired"] as? JsonPrimitive)?.takeIf { !it.isString }?.contentOrNull == "true",
      multi = (q["multi"] as? JsonPrimitive)?.takeIf { !it.isString }?.contentOrNull == "true",
      minSelected = (q["minSelected"] as? JsonPrimitive)?.intOrNull,
      maxSelected = (q["maxSelected"] as? JsonPrimitive)?.intOrNull,
      imageUrl = q.str("imageUrl"),
      alt = q.str("alt"),
      maxPoints = (q["maxPoints"] as? JsonPrimitive)?.intOrNull,
      aspectRatio = (q["aspectRatio"] as? JsonPrimitive)?.doubleOrNull,
      backgroundImageUrl = q.str("backgroundImageUrl"),
      calculated = calculated,
      step = (q["step"] as? JsonPrimitive)?.doubleOrNull,
      points = (q["points"] as? JsonPrimitive)?.intOrNull,
      shape = q.str("shape"),
      leftLabel = q.str("leftLabel"),
      centerLabel = q.str("centerLabel"),
      rightLabel = q.str("rightLabel"),
      caption = q.str("caption"),
      body = q.str("body"),
      agreeLabel = q.str("agreeLabel"),
      components = (q["components"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }.orEmpty(),
      formats = (q["formats"] as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content }.orEmpty(),
    )
  }

  internal fun kindOf(
    type: String,
    repeat: Boolean,
    hasInlineChoices: Boolean,
    hasCalculate: Boolean,
    insideRepeat: Boolean = false,
    hasGrid: Boolean = false,
  ): QuestionKind =
    when (type) {
      "text", "regex" -> QuestionKind.TEXT
      "multiline" -> QuestionKind.MULTILINE
      "email" -> QuestionKind.EMAIL
      "url" -> QuestionKind.URL
      "phone" -> QuestionKind.PHONE
      "number" -> QuestionKind.NUMBER
      "integer" -> QuestionKind.INTEGER
      "boolean" -> QuestionKind.BOOLEAN
      "select-one" -> if (hasInlineChoices) QuestionKind.SELECT_ONE else QuestionKind.UNSUPPORTED
      "select-many" -> if (hasInlineChoices) QuestionKind.SELECT_MANY else QuestionKind.UNSUPPORTED
      "date" -> QuestionKind.DATE
      "time" -> QuestionKind.TIME
      "datetime" -> QuestionKind.DATETIME
      "note" -> QuestionKind.NOTE
      "divider" -> QuestionKind.DIVIDER
      "calculated" -> QuestionKind.CALCULATED
      // Files are kept on the device and uploaded with the record. A file in an entry of a repeating group is
      // named in the entry's answer by a placeholder and put in place when the record is sent.
      "photo" -> QuestionKind.PHOTO
      "signature" -> QuestionKind.SIGNATURE
      "audio" -> QuestionKind.AUDIO
      "video" -> QuestionKind.VIDEO
      "file" -> QuestionKind.FILE
      "geopoint" -> QuestionKind.GEOPOINT
      "geotrace" -> QuestionKind.GEOTRACE
      "geoshape" -> QuestionKind.GEOSHAPE
      "area-buffer" -> QuestionKind.AREA_BUFFER
      "route" -> QuestionKind.ROUTE
      "pick-feature" -> QuestionKind.PICK_FEATURE
      "barcode" -> QuestionKind.BARCODE
      "acknowledge" -> QuestionKind.ACKNOWLEDGE
      "name" -> QuestionKind.NAME
      "address" -> QuestionKind.ADDRESS
      "ranking" -> if (hasInlineChoices) QuestionKind.RANKING else QuestionKind.UNSUPPORTED
      "matrix-single" -> if (hasGrid) QuestionKind.MATRIX_SINGLE else QuestionKind.UNSUPPORTED
      "matrix-multi" -> if (hasGrid) QuestionKind.MATRIX_MULTI else QuestionKind.UNSUPPORTED
      "matrix-dropdown" -> if (hasGrid) QuestionKind.MATRIX_DROPDOWN else QuestionKind.UNSUPPORTED
      "matrix-rating" -> if (hasGrid) QuestionKind.MATRIX_RATING else QuestionKind.UNSUPPORTED
      "slider" -> QuestionKind.SLIDER
      "rating" -> QuestionKind.RATING
      "likert" -> QuestionKind.LIKERT
      "nps" -> QuestionKind.NPS
      "group" -> if (repeat) QuestionKind.REPEAT else QuestionKind.GROUP
      "page" -> if (insideRepeat) QuestionKind.SKIPPED else QuestionKind.PAGE
      "image-choice" -> QuestionKind.IMAGE_CHOICE
      "image-display" -> QuestionKind.IMAGE_DISPLAY
      "image-hotspot" -> QuestionKind.IMAGE_HOTSPOT
      "sketch" -> QuestionKind.SKETCH
      "hidden" -> QuestionKind.SKIPPED
      // A calculated value on an otherwise unsupported type is still
      // just a value to show.
      else -> if (hasCalculate) QuestionKind.CALCULATED else QuestionKind.UNSUPPORTED
    }

  /** The schema with one question (and its descendants) removed, for the engine. */
  fun withoutQuestion(schema: JsonObject, id: String?): JsonObject {
    if (id == null) return schema
    fun strip(arr: JsonArray): JsonArray = JsonArray(
      arr.filterNot { (it as? JsonObject)?.str("id") == id }.map { el ->
        val o = el as? JsonObject
        val kids = o?.get("children") as? JsonArray
        if (o != null && kids != null) JsonObject(o + ("children" to strip(kids))) else el
      },
    )
    val qs = schema["questions"] as? JsonArray ?: return schema
    return JsonObject(schema + ("questions" to strip(qs)))
  }

  private fun JsonObject.str(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}
