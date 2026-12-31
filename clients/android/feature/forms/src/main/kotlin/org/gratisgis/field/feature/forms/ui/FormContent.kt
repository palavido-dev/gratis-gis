// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.foundation.focusable
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.zIndex
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.core.engine.OversizedInline
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.QuestionState
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind
import org.gratisgis.field.feature.forms.model.ResponsePath
import org.gratisgis.field.feature.forms.model.SketchBudget

/**
 * What a question control may call. Plain parameters only, so this
 * module never depends on the camera, the database or the location
 * lane: `:app` wires each one. Every `path` is a question id, or
 * `group[1].child` for an answer inside a repeating group's entry.
 */
class FormCallbacks(
  /** Store an answer (null clears). [raw] is the text as typed, when there is one. */
  val onAnswer: (path: String, value: JsonElement?, raw: String?) -> Unit,
  /** The photo question's "Add photo": the host captures and then
   *  hands the new blob id back through [onAnswer] or its own state. */
  val onTakePhoto: (questionKey: String) -> Unit = {},
  /** The photo question's "From gallery": the host opens the system photo picker and stores the chosen picture. */
  val onPickPhoto: (questionKey: String) -> Unit = {},
  /** Remove one file (photo, signature, audio clip or file) from a question and from the device. */
  val onRemovePhoto: (questionKey: String, blobId: String) -> Unit = { _, _ -> },
  /** A repeating group's "Add an entry". */
  val onAddEntry: (groupPath: String) -> Unit = {},
  val onRemoveEntry: (groupPath: String, index: Int) -> Unit = { _, _ -> },
  /** A signature was drawn: the PNG to keep as the question's attachment. */
  val onSaveSignature: (questionKey: String, png: ByteArray) -> Unit = { _, _ -> },
  /** A barcode question's Scan button: the host opens the scanner and answers through [onAnswer]. */
  val onScanBarcode: (questionKey: String) -> Unit = {},
  val onRecordAudio: (questionKey: String) -> Unit = {},
  /** How many more recordings or files an audio or file question takes (its count less what the record holds), or null for any. */
  val fileRoom: (questionKey: String) -> Int? = { null },
  /** A video question's Record: the host opens the video recorder for the question. */
  val onRecordVideo: (questionKey: String) -> Unit = {},
  /** The file question's Add: the host opens the picker for [accept] (the author's filter, if any). */
  val onPickFile: (questionKey: String, accept: String?) -> Unit = { _, _ -> },
  /** The names of the files a question already holds on the record (an edit), in order; empty for none. */
  val storedFiles: (questionKey: String) -> List<String> = { emptyList() },
  /** Take the [index]th stored file off the record when the edit is saved. */
  val onRemoveStored: (questionKey: String, index: Int) -> Unit = { _, _ -> },
  /**
   * True where the host cannot capture signatures, audio or files (editing an
   * existing record): those questions show what is already there, read-only,
   * with a line saying to change it on the web.
   */
  val filesWebOnly: Boolean = false,
  /** The receiver's latest position as latitude and longitude, or null with no fix. */
  val currentLocation: () -> Pair<Double, Double>? = { null },
  /** A location question's Pick on map: the host opens a map and answers through [onAnswer]. Null where it cannot. */
  val onPickOnMap: ((questionKey: String) -> Unit)? = null,
  /** A path or area question's Draw: the host opens a map to draw it on and answers through [onAnswer]. Null where it cannot. */
  val onDrawShape: ((questionKey: String) -> Unit)? = null,
  /** "12 points, 124 m" for a path or area answer, in the person's units; null when there is nothing to say. */
  val describeShape: (type: String, answer: kotlinx.serialization.json.JsonElement?) -> String? = { _, _ -> null },
  /**
   * The name of the feature a pick-a-feature answer points to, looked up on this phone's own copy of the layer or on the
   * portal with the person's own access; null when they cannot read it (or it is gone), so the question says so.
   */
  val describePick: suspend (q: org.gratisgis.field.feature.forms.model.FormQuestion, answer: kotlinx.serialization.json.JsonElement?) -> String? = { _, _ -> null },
  /** True while a drawing of this question is kept unfinished, so the button says it will be continued. */
  val shapeDraftKept: (questionKey: String) -> Boolean = { false },
  /** An image question's picture at an address, no wider than a size, or null when there is none to show. */
  val loadPicture: PictureLoader = { _, _ -> null },
  /** Drawings in progress, kept by the form screen's view model so a rotation never loses them. */
  val sketchDrafts: SketchDrafts = SketchDrafts(),
  /** The question a full-screen capture was opened from, once it has closed: it takes the focus back (so a screen reader returns to it). */
  val focusBack: String? = null,
  /** Called once [focusBack] has been given the focus. */
  val onFocusBackDone: () -> Unit = {},
  /**
   * Repeating sections of the record being edited that hold a picture too big for this phone. A repeat is sent whole, so
   * editing one entry would overwrite the real pictures in the others: it is shown as it is, with a line saying to change it on the web.
   */
  val lockedRepeats: Set<String> = emptySet(),
)

/**
 * The questions of a form, driven only by the engine's results in
 * [snapshot]: visible, required and read-only come from `form.state`,
 * messages from `form.validate`. The caller owns scrolling.
 * [blobs] is what the host knows about each captured file's id.
 */
@Composable
fun FormContent(
  questions: List<FormQuestion>,
  snapshot: FormSnapshot,
  callbacks: FormCallbacks,
  modifier: Modifier = Modifier,
  blobs: Map<String, BlobInfo> = emptyMap(),
  /** The answer path just filled by voice: that question is scrolled into view and highlighted for a moment. */
  spotlight: String? = null,
  /** False while the person is dragging the list or typing: a highlighted question is then not scrolled to. */
  allowScroll: Boolean = true,
  /** The answer path of the next question waiting for a spoken answer, outlined with a dashed line; null for none. */
  nextUp: String? = null,
  /** Voice is listening on this form: questions get the highlight and outline treatment (and its padding). */
  voiceOn: Boolean = false,
) {
  val voice = VoiceHints(voiceOn, spotlight, allowScroll, nextUp)
  Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) {
    for (q in questions) QuestionRow(q, snapshot, callbacks, blobs, prefix = "", scope = snapshot.response, spotlight = voice)
  }
}

@Composable
private fun QuestionRow(
  q: FormQuestion,
  snap: FormSnapshot,
  cb: FormCallbacks,
  blobs: Map<String, BlobInfo>,
  /** `group[1].` inside a repeating group's entry, else empty. */
  prefix: String,
  /** The object this question's answer lives in: the response, or the entry. */
  scope: JsonObject,
  spotlight: VoiceHints = VoiceHints.NONE,
) {
  if (q.kind == QuestionKind.SKIPPED || q.kind == QuestionKind.PAGE) return
  val path = prefix + q.id
  val state = snap.states[path]
  if (state != null && !state.visible) return
  val error = snap.errors[path]

  when (q.kind) {
    QuestionKind.GROUP -> Column(
      modifier = Modifier.fillMaxWidth().testTag("form.group.$path"),
      verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
      Text(q.label, style = MaterialTheme.typography.titleMedium)
      for (child in q.children) QuestionRow(child, snap, cb, blobs, prefix, scope, spotlight)
    }
    QuestionKind.REPEAT -> if (path in cb.lockedRepeats) {
      Column(modifier = Modifier.fillMaxWidth().testTag("form.repeat.locked.$path"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(q.label, style = MaterialTheme.typography.titleMedium)
        Text(stringResource(R.string.form_repeat_picture_too_large), style = MaterialTheme.typography.bodyMedium)
      }
    } else {
      RepeatGroup(q, path, snap, cb, blobs, scope, error, spotlight)
    }
    QuestionKind.DIVIDER -> HorizontalDivider(Modifier.padding(vertical = 4.dp))
    QuestionKind.NOTE -> Column(Modifier.fillMaxWidth().testTag("form.q.$path")) {
      Text(q.label, style = MaterialTheme.typography.bodyLarge)
      q.hint?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
    }
    else -> if (!spotlight.on) {
      // Without voice listening the question is drawn as it always was: no extra padding, border or tint.
      PlainQuestion(q, path, scope, snap, state, cb, blobs, error)
    } else {
      val lit = spotlight.lit == path
      val next = !lit && spotlight.next == path
      val inView = remember { BringIntoViewRequester() }
      val scrollOk by rememberUpdatedState(spotlight.allowScroll)
      // The question a spoken value just went into: scrolled into view (unless the person is dragging or typing) and
      // tinted for a moment, so they see it land.
      LaunchedEffect(lit) { if (lit && scrollOk) inView.bringIntoView() }
      val primary = MaterialTheme.colorScheme.primary
      val outline = MaterialTheme.colorScheme.outline
      // While voice is listening every question has the same padding and a border (clear unless lit), so lighting one
      // up never changes its size. The "just set" badge sits on the top border and takes no room.
      Box(Modifier.fillMaxWidth().bringIntoViewRequester(inView)) {
        // Placed first so TalkBack says it before the question; zIndex keeps it drawn on top.
        if (next) {
          Text(
            stringResource(R.string.voice_next_question),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurface,
            modifier = Modifier
              .align(Alignment.TopEnd)
              .zIndex(1f)
              .layout { measurable, constraints ->
                val placeable = measurable.measure(constraints)
                layout(placeable.width, 0) { placeable.place(0, -placeable.height + 4.dp.roundToPx()) }
              }
              .padding(end = 12.dp)
              .background(MaterialTheme.colorScheme.surface, MaterialTheme.shapes.small)
              .border(1.dp, outline, MaterialTheme.shapes.small)
              .padding(horizontal = 8.dp, vertical = 2.dp)
              .testTag("form.voice.next"),
          )
        }
        Column(
          modifier = Modifier
            .fillMaxWidth()
            .background(if (lit) MaterialTheme.colorScheme.primaryContainer else Color.Transparent, MaterialTheme.shapes.medium)
            .then(
              if (next) {
                Modifier.drawBehind {
                  drawRoundRect(
                    color = outline,
                    cornerRadius = CornerRadius(12.dp.toPx()),
                    style = Stroke(width = 2.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(14f, 10f))),
                  )
                }
              } else {
                Modifier.border(2.dp, if (lit) primary else Color.Transparent, MaterialTheme.shapes.medium)
              },
            )
            .padding(8.dp),
        ) {
          CompositionLocalProvider(LocalContentColor provides if (lit) MaterialTheme.colorScheme.onPrimaryContainer else LocalContentColor.current) {
            PlainQuestion(q, path, scope, snap, state, cb, blobs, error)
          }
        }
        if (lit) {
          Text(
            stringResource(R.string.voice_just_set),
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onPrimary,
            modifier = Modifier
              .align(Alignment.TopEnd)
              // Placed just above the border and reported as no height, so it never moves anything or sits on a label.
              .layout { measurable, constraints ->
                val placeable = measurable.measure(constraints)
                layout(placeable.width, 0) { placeable.place(0, -placeable.height + 4.dp.roundToPx()) }
              }
              .padding(end = 12.dp)
              .background(primary, MaterialTheme.shapes.small)
              .padding(horizontal = 8.dp, vertical = 2.dp)
              .testTag("form.voice.just_set"),
          )
        }
      }
    }
  }
}

@Composable
private fun PlainQuestion(
  q: FormQuestion,
  path: String,
  scope: JsonObject,
  snap: FormSnapshot,
  state: QuestionState?,
  cb: FormCallbacks,
  blobs: Map<String, BlobInfo>,
  error: String?,
) {
  // After a scanner, recorder or map over the form closes, focus returns to the question that opened it; a screen
  // reader would otherwise start again from the top of the form.
  val back = cb.focusBack == path
  val focus = remember { androidx.compose.ui.focus.FocusRequester() }
  // A focus stop only while it holds the focus it was just given (taking the modifier off earlier would drop that
  // focus), so the question is not a stop for the keyboard's Tab key afterwards.
  var kept by remember { androidx.compose.runtime.mutableStateOf(false) }
  var held by remember { androidx.compose.runtime.mutableStateOf(false) }
  LaunchedEffect(back) {
    if (back) {
      kept = true
      runCatching { focus.requestFocus() }
      cb.onFocusBackDone()
    }
  }
  Column(
    modifier = Modifier.fillMaxWidth().testTag("form.q.$path")
      .then(
        if (back || kept) {
          Modifier
            .onFocusChanged { st ->
              if (st.isFocused) {
                held = true
              } else if (held) {
                held = false
                kept = false
              }
            }
            .focusRequester(focus)
            .focusable()
        } else {
          Modifier
        },
      ),
    verticalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    QuestionBody(q, path, scope, snap, state, cb, blobs)
    q.hint?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
    if (error != null) {
      Text(
        error,
        color = MaterialTheme.colorScheme.error,
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.testTag("form.error.$path"),
      )
    }
  }
}

/** A repeating group (design `1g`): a card with a count, numbered entries, and "Add an entry". */
@Composable
private fun RepeatGroup(
  q: FormQuestion,
  path: String,
  snap: FormSnapshot,
  cb: FormCallbacks,
  blobs: Map<String, BlobInfo>,
  scope: JsonObject,
  error: String?,
  spotlight: VoiceHints = VoiceHints.NONE,
) {
  val entries = (scope[q.id] as? JsonArray).orEmpty()
  val atMax = q.maxEntries != null && entries.size >= q.maxEntries
  OutlinedCard(
    modifier = Modifier.fillMaxWidth().testTag("form.repeat.$path"),
    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
  ) {
    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
        Text(q.label, style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
        Text(
          entries.size.toString(),
          style = MaterialTheme.typography.labelLarge,
          modifier = Modifier.testTag("form.repeat.count.$path"),
        )
      }
      q.hint?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
      entries.forEachIndexed { i, entry ->
        val entryObject = entry as? JsonObject ?: JsonObject(emptyMap())
        Column(
          modifier = Modifier.fillMaxWidth().testTag("form.repeat.entry.$path.$i"),
          verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
          HorizontalDivider()
          Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
            Text("#${i + 1}", style = MaterialTheme.typography.labelLarge)
            var removing by remember(path, i) { mutableStateOf(false) }
            if (removing) {
              ConfirmDiscardDialog(
                title = stringResource(R.string.form_entry_remove_title),
                message = stringResource(R.string.form_entry_remove_message),
                confirmText = stringResource(R.string.form_remove_entry),
                confirmTag = "form.repeat.remove.confirm.$path.$i",
                keepTag = "form.repeat.remove.keep.$path.$i",
                onConfirm = { removing = false; cb.onRemoveEntry(path, i) },
                onKeep = { removing = false },
              )
            }
            TextButton(onClick = { removing = true }, modifier = Modifier.heightIn(min = 48.dp).testTag("form.repeat.remove.$path.$i")) {
              Text(stringResource(R.string.form_remove_entry))
            }
          }
          for (child in q.children) {
            QuestionRow(child, snap, cb, blobs, prefix = ResponsePath.entryPrefix(path, i), scope = entryObject, spotlight = spotlight)
          }
        }
      }
      if (error != null) {
        Text(
          error,
          color = MaterialTheme.colorScheme.error,
          style = MaterialTheme.typography.bodySmall,
          modifier = Modifier.testTag("form.error.$path"),
        )
      }
      if (!atMax) {
        OutlinedButton(onClick = { cb.onAddEntry(path) }, modifier = Modifier.testTag("form.repeat.add.$path")) {
          Text(q.addLabel ?: stringResource(R.string.form_add_entry))
        }
      }
    }
  }
}

@Composable
private fun QuestionBody(
  q: FormQuestion,
  path: String,
  scope: JsonObject,
  snap: FormSnapshot,
  state: QuestionState?,
  cb: FormCallbacks,
  blobs: Map<String, BlobInfo>,
) {
  val required = state?.required == true
  val enabled = state?.readOnly != true
  val label = if (required) "${q.label} *" else q.label
  val value = scope[q.id]
  // Any answer that is only the stand-in for a picture too big for this phone is shown as that and cannot be typed over: a
  // changed value would be sent and overwrite the portal's. (A sketch shows it in its own way.)
  if (q.kind != QuestionKind.SKETCH && OversizedInline.isMarker(value)) {
    Text(label, style = MaterialTheme.typography.bodyLarge)
    Text(stringResource(R.string.form_value_too_large), style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("form.q.too_large.$path"))
    return
  }
  when (q.kind) {
    QuestionKind.TEXT, QuestionKind.MULTILINE, QuestionKind.EMAIL, QuestionKind.URL,
    QuestionKind.PHONE, QuestionKind.NUMBER, QuestionKind.INTEGER,
    -> TextQuestion(q, path, label, AnswerCodec.toText(value), snap.raw[path], enabled) { text ->
      cb.onAnswer(path, AnswerCodec.fromText(q.kind, text), text)
    }
    QuestionKind.CALCULATED -> ReadOnlyValue(path, label, AnswerCodec.toText(value))
    QuestionKind.BOOLEAN -> BooleanQuestion(path, label, AnswerCodec.toBoolean(value), enabled) {
      cb.onAnswer(path, AnswerCodec.fromBoolean(it), null)
    }
    QuestionKind.SELECT_ONE -> SelectOneQuestion(q, path, label, AnswerCodec.toText(value), enabled) {
      cb.onAnswer(path, AnswerCodec.fromChoice(it), null)
    }
    QuestionKind.SELECT_MANY -> SelectManyQuestion(q, path, label, AnswerCodec.toChoices(value), enabled) {
      cb.onAnswer(path, AnswerCodec.fromChoices(it), null)
    }
    QuestionKind.RANKING -> RankingQuestion(q, path, label, AnswerCodec.toChoices(value), enabled) {
      cb.onAnswer(path, AnswerCodec.fromChoices(it), null)
    }
    QuestionKind.IMAGE_CHOICE -> ImageChoiceQuestion(q, path, label, value, enabled, cb.loadPicture) { cb.onAnswer(path, it, null) }
    QuestionKind.IMAGE_DISPLAY -> ImageDisplayQuestion(q, path, cb.loadPicture)
    QuestionKind.IMAGE_HOTSPOT -> HotspotQuestion(q, path, label, value, enabled, cb.loadPicture) { cb.onAnswer(path, it, null) }
    QuestionKind.SKETCH -> SketchQuestion(q, path, label, value, enabled, SketchBudget.inlinePictureChars(snap.response), cb.loadPicture, cb.sketchDrafts) { cb.onAnswer(path, it, null) }
    QuestionKind.DATE, QuestionKind.TIME, QuestionKind.DATETIME ->
      DateTimeQuestion(q, path, label, AnswerCodec.toText(value), enabled) { cb.onAnswer(path, it, null) }
    QuestionKind.PHOTO -> {
      val ids = AnswerCodec.toBlobIds(value)
      BlobQuestion(
        path, label, ids, blobs, enabled, tagKind = "photo",
        emptyText = stringResource(R.string.form_no_photos),
        countText = stringResource(R.string.form_photo_count, ids.size),
        addText = stringResource(R.string.form_add_photo),
        onAdd = { cb.onTakePhoto(path) },
        onRemove = { blob -> cb.onRemovePhoto(path, blob) },
        showImages = true,
        secondaryText = stringResource(R.string.form_add_photo_gallery),
        onSecondary = { cb.onPickPhoto(path) },
        full = ids.size >= (q.maxCount ?: 1).coerceAtLeast(1),
      )
    }
    QuestionKind.SIGNATURE, QuestionKind.AUDIO, QuestionKind.VIDEO, QuestionKind.FILE -> if (cb.filesWebOnly) {
      ExistingFilesQuestion(path, label, (value as? kotlinx.serialization.json.JsonArray)?.size ?: 0)
    } else when (q.kind) {
    QuestionKind.SIGNATURE -> SignatureQuestion(
      path, label, AnswerCodec.toBlobIds(value), blobs, enabled,
      onSave = { png -> cb.onSaveSignature(path, png) },
      onRemove = { blob -> cb.onRemovePhoto(path, blob) },
    )
    QuestionKind.AUDIO -> {
      val ids = AnswerCodec.toBlobIds(value)
      BlobQuestion(
        path, label, ids, blobs, enabled, tagKind = "blob",
        emptyText = stringResource(R.string.form_no_audio),
        countText = stringResource(R.string.form_audio_count, ids.size),
        addText = stringResource(R.string.form_record_audio),
        onAdd = { cb.onRecordAudio(path) },
        onRemove = { blob -> cb.onRemovePhoto(path, blob) },
        showImages = false,
        full = cb.fileRoom(path)?.let { ids.size >= it } == true,
      )
    }
    QuestionKind.VIDEO -> {
      val ids = AnswerCodec.toBlobIds(value)
      BlobQuestion(
        path, label, ids, blobs, enabled, tagKind = "blob",
        emptyText = stringResource(R.string.form_no_video),
        countText = stringResource(R.string.form_video_count, ids.size),
        addText = stringResource(if (ids.isEmpty()) R.string.form_record_video else R.string.form_record_video_again),
        onAdd = { cb.onRecordVideo(path) },
        onRemove = { blob -> cb.onRemovePhoto(path, blob) },
        showImages = false,
      )
    }
    QuestionKind.FILE -> {
      val ids = AnswerCodec.toBlobIds(value)
      BlobQuestion(
        path, label, ids, blobs, enabled, tagKind = "blob",
        emptyText = stringResource(R.string.form_no_files),
        countText = stringResource(R.string.form_file_count, ids.size),
        addText = stringResource(R.string.form_add_file),
        onAdd = { cb.onPickFile(path, q.accept) },
        onRemove = { blob -> cb.onRemovePhoto(path, blob) },
        showImages = false,
        full = cb.fileRoom(path)?.let { ids.size >= it } == true,
      )
    }
    else -> Unit
    }
    QuestionKind.GEOPOINT -> GeopointQuestion(
      path, label, value, enabled, cb.currentLocation,
      // A question the author set to GPS or typed coordinates only has no map pick.
      onPickOnMap = cb.onPickOnMap?.takeIf { q.capture != "gps" && q.capture != "manual" }?.let { pick -> { pick(path) } },
    ) { cb.onAnswer(path, it, null) }
    QuestionKind.GEOTRACE, QuestionKind.GEOSHAPE, QuestionKind.AREA_BUFFER, QuestionKind.ROUTE -> ShapeQuestion(
      q, path, label, value, enabled,
      summary = cb.describeShape(q.type, value),
      draftKept = cb.shapeDraftKept(path),
      onDraw = cb.onDrawShape?.let { draw -> { draw(path) } },
    ) { cb.onAnswer(path, it, null) }
    QuestionKind.PICK_FEATURE -> PickQuestion(
      q, path, label, value, enabled,
      describe = cb.describePick,
      onChoose = cb.onDrawShape?.let { open -> { open(path) } },
    ) { cb.onAnswer(path, it, null) }
    QuestionKind.ACKNOWLEDGE -> AcknowledgeQuestion(q, path, label, AnswerCodec.toAcknowledged(value), AnswerCodec.acknowledgedAt(value), enabled) { checked, body, agree ->
      cb.onAnswer(path, AnswerCodec.acknowledge(checked, body, agree), null)
    }
    QuestionKind.NAME, QuestionKind.ADDRESS -> PartsQuestion(q, path, label, AnswerCodec.toParts(value), enabled) {
      cb.onAnswer(path, AnswerCodec.fromParts(it), null)
    }
    QuestionKind.MATRIX_SINGLE -> MatrixSingleQuestion(q, path, label, AnswerCodec.toRows(value), enabled, snap.errors[path] != null) { cb.onAnswer(path, AnswerCodec.fromRows(it), null) }
    QuestionKind.MATRIX_RATING -> MatrixRatingQuestion(q, path, label, AnswerCodec.toRows(value), enabled, snap.errors[path] != null) { cb.onAnswer(path, AnswerCodec.fromRows(it), null) }
    QuestionKind.MATRIX_MULTI -> MatrixMultiQuestion(q, path, label, AnswerCodec.toRows(value), enabled) { cb.onAnswer(path, AnswerCodec.fromRows(it), null) }
    QuestionKind.MATRIX_DROPDOWN -> MatrixDropdownQuestion(q, path, label, AnswerCodec.toRows(value), enabled) { cb.onAnswer(path, AnswerCodec.fromRows(it), null) }
    QuestionKind.SLIDER -> SliderQuestion(q, path, label, AnswerCodec.toNumber(value), enabled) { cb.onAnswer(path, AnswerCodec.fromNumber(it), null) }
    QuestionKind.RATING -> RatingQuestion(q, path, label, AnswerCodec.toNumber(value), enabled) { cb.onAnswer(path, AnswerCodec.fromNumber(it), null) }
    QuestionKind.LIKERT, QuestionKind.NPS ->
      ScaleQuestion(q, path, label, AnswerCodec.toNumber(value), enabled) { cb.onAnswer(path, AnswerCodec.fromNumber(it), null) }
    QuestionKind.BARCODE -> BarcodeQuestion(
      path, label, AnswerCodec.toText(value), snap.raw[path], enabled,
      onScan = { cb.onScanBarcode(path) },
      onText = { text -> cb.onAnswer(path, AnswerCodec.fromText(QuestionKind.TEXT, text), text) },
    )
    // A choice question with no choices is missing its pick list (not downloaded, and not fetched when the form opened).
    else -> UnsupportedQuestion(path, label, required, listMissing = q.type == "select-one" || q.type == "select-many" || q.type == "ranking")
  }
  // What the record already holds for a file question, from before this edit: listed, and removable.
  if (q.kind == QuestionKind.PHOTO || q.kind == QuestionKind.SIGNATURE || q.kind == QuestionKind.AUDIO || q.kind == QuestionKind.VIDEO || q.kind == QuestionKind.FILE) {
    val stored = cb.storedFiles(path)
    if (stored.isNotEmpty()) StoredFiles(path, stored, enabled) { index -> cb.onRemoveStored(path, index) }
  }
}

/** A signature, audio or file answer the device cannot change: what is there, and where to change it. */
@Composable
internal fun ExistingFilesQuestion(id: String, label: String, count: Int) {
  Column(modifier = Modifier.testTag("form.web.$id")) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    Text(stringResource(R.string.form_file_count, count), style = MaterialTheme.typography.bodyMedium)
    Text(
      stringResource(R.string.form_change_on_web),
      style = MaterialTheme.typography.bodySmall,
      color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
  }
}

@Composable
internal fun UnsupportedQuestion(id: String, label: String, required: Boolean = false, listMissing: Boolean = false) {
  Column(modifier = Modifier.testTag("form.web.$id")) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    Text(
      stringResource(if (listMissing) R.string.form_list_missing else R.string.form_web_only),
      style = MaterialTheme.typography.bodyMedium,
      color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
    if (required) {
      Text(
        stringResource(R.string.form_web_required),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.error,
        modifier = Modifier.testTag("form.web_required.$id"),
      )
    }
  }
}

@Composable
internal fun ReadOnlyValue(id: String, label: String, text: String) {
  Column(modifier = Modifier.testTag("form.value.$id").semantics(mergeDescendants = true) {}) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    Text(text.ifEmpty { "-" }, style = MaterialTheme.typography.bodyLarge)
  }
}

/** What the form shows while voice is filling it: the question just set, the next one to answer, and whether to scroll. */
internal data class VoiceHints(val on: Boolean, val lit: String?, val allowScroll: Boolean, val next: String?) {
  companion object {
    val NONE = VoiceHints(false, null, true, null)
  }
}

/**
 * The first visible question, in form order, that has no answer yet and that voice can fill ([voiceIds], the ids the
 * form's voice vocabulary offers): what to say next. Photos, signatures, locations, barcodes, audio, files, calculated
 * and read-only questions are never named, and neither are questions in repeating groups.
 */
fun firstUnanswered(questions: List<FormQuestion>, snapshot: FormSnapshot, voiceIds: Set<String>): String? {
  for (q in questions) {
    if (snapshot.states[q.id]?.visible == false) continue
    when (q.kind) {
      QuestionKind.GROUP -> firstUnanswered(q.children, snapshot, voiceIds)?.let { return it }
      QuestionKind.REPEAT -> Unit
      else -> {
        if (q.id !in voiceIds) continue
        val v = snapshot.response[q.id]
        val empty = v == null || v is kotlinx.serialization.json.JsonNull ||
          (v is kotlinx.serialization.json.JsonPrimitive && v.isString && v.content.isEmpty())
        if (empty && snapshot.states[q.id]?.readOnly != true) return q.id
      }
    }
  }
  return null
}
