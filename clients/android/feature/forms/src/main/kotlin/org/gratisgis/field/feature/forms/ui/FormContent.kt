// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonElement
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.QuestionState
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind

/** What a question control may call. Plain parameters only, so this
 *  module never depends on the camera or the database. */
class FormCallbacks(
  /** Store an answer (null clears). [raw] is the text as typed, when there is one. */
  val onAnswer: (id: String, value: JsonElement?, raw: String?) -> Unit,
  /** The photo question's "Add photo": the host captures and then
   *  hands the new blob id back through [onAnswer] or its own state. */
  val onTakePhoto: (questionKey: String) -> Unit = {},
  val onRemovePhoto: (questionKey: String, blobId: String) -> Unit = { _, _ -> },
)

/** Draws one blob. The camera lane supplies the real thumbnail. */
typealias PhotoThumbnail = @Composable (blobId: String) -> Unit

/**
 * The questions of a form, driven only by the engine's results in
 * [snapshot]: visible, required and read-only come from `form.state`,
 * messages from `form.validate`. The caller owns scrolling.
 */
@Composable
fun FormContent(
  questions: List<FormQuestion>,
  snapshot: FormSnapshot,
  callbacks: FormCallbacks,
  modifier: Modifier = Modifier,
  photoThumbnail: PhotoThumbnail = { DefaultPhotoThumbnail(it) },
) {
  Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) {
    for (q in questions) QuestionRow(q, snapshot, callbacks, photoThumbnail)
  }
}

@Composable
private fun QuestionRow(q: FormQuestion, snap: FormSnapshot, cb: FormCallbacks, thumb: PhotoThumbnail) {
  if (q.kind == QuestionKind.SKIPPED) return
  val state = snap.states[q.id]
  if (state != null && !state.visible) return
  val error = snap.errors[q.id]

  when (q.kind) {
    QuestionKind.GROUP -> Column(
      modifier = Modifier.fillMaxWidth().testTag("form.group.${q.id}"),
      verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
      Text(q.label, style = MaterialTheme.typography.titleMedium)
      for (child in q.children) QuestionRow(child, snap, cb, thumb)
    }
    QuestionKind.DIVIDER -> HorizontalDivider(Modifier.padding(vertical = 4.dp))
    QuestionKind.NOTE -> Column(Modifier.fillMaxWidth().testTag("form.q.${q.id}")) {
      Text(q.label, style = MaterialTheme.typography.bodyLarge)
      q.hint?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
    }
    else -> Column(
      modifier = Modifier.fillMaxWidth().testTag("form.q.${q.id}"),
      verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      QuestionBody(q, snap, state, cb, thumb)
      q.hint?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
      if (error != null) {
        Text(
          error,
          color = MaterialTheme.colorScheme.error,
          style = MaterialTheme.typography.bodySmall,
          modifier = Modifier.testTag("form.error.${q.id}"),
        )
      }
    }
  }
}

@Composable
private fun QuestionBody(
  q: FormQuestion,
  snap: FormSnapshot,
  state: QuestionState?,
  cb: FormCallbacks,
  thumb: PhotoThumbnail,
) {
  val required = state?.required == true
  val enabled = state?.readOnly != true
  val label = if (required) "${q.label} *" else q.label
  val value = snap.response[q.id]
  when (q.kind) {
    QuestionKind.TEXT, QuestionKind.MULTILINE, QuestionKind.EMAIL, QuestionKind.URL,
    QuestionKind.PHONE, QuestionKind.NUMBER, QuestionKind.INTEGER,
    -> TextQuestion(q, label, AnswerCodec.toText(value), snap.raw[q.id], enabled) { text ->
      cb.onAnswer(q.id, AnswerCodec.fromText(q.kind, text), text)
    }
    QuestionKind.CALCULATED -> ReadOnlyValue(q.id, label, AnswerCodec.toText(value))
    QuestionKind.BOOLEAN -> BooleanQuestion(q.id, label, AnswerCodec.toBoolean(value), enabled) {
      cb.onAnswer(q.id, AnswerCodec.fromBoolean(it), null)
    }
    QuestionKind.SELECT_ONE -> SelectOneQuestion(q, label, AnswerCodec.toText(value), enabled) {
      cb.onAnswer(q.id, AnswerCodec.fromChoice(it), null)
    }
    QuestionKind.SELECT_MANY -> SelectManyQuestion(q, label, AnswerCodec.toChoices(value), enabled) {
      cb.onAnswer(q.id, AnswerCodec.fromChoices(it), null)
    }
    QuestionKind.DATE, QuestionKind.TIME, QuestionKind.DATETIME ->
      DateTimeQuestion(q, label, AnswerCodec.toText(value), enabled) { cb.onAnswer(q.id, it, null) }
    QuestionKind.PHOTO -> PhotoQuestion(
      q.id,
      label,
      AnswerCodec.toBlobIds(value),
      enabled,
      thumb,
      onAdd = { cb.onTakePhoto(q.id) },
      onRemove = { blob -> cb.onRemovePhoto(q.id, blob) },
    )
    else -> UnsupportedQuestion(q.id, label, required)
  }
}

@Composable
internal fun UnsupportedQuestion(id: String, label: String, required: Boolean = false) {
  Column(modifier = Modifier.testTag("form.web.$id")) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    Text(
      stringResource(R.string.form_web_only),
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
