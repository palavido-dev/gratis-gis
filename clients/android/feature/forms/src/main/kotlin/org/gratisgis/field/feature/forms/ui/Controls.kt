// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import android.app.DatePickerDialog
import android.app.TimePickerDialog
import android.text.format.DateFormat
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonElement
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind
import java.util.Calendar

@Composable
internal fun TextQuestion(
  q: FormQuestion,
  label: String,
  shown: String,
  raw: String?,
  enabled: Boolean,
  onText: (String) -> Unit,
) {
  // The box keeps its own text: the engine round trip is asynchronous,
  // and a controlled field fed from it drops keystrokes.
  var text by remember(q.id) { mutableStateOf(raw ?: shown) }
  val keyboard = when (q.kind) {
    QuestionKind.INTEGER -> KeyboardType.Number
    QuestionKind.NUMBER -> KeyboardType.Decimal
    QuestionKind.EMAIL -> KeyboardType.Email
    QuestionKind.URL -> KeyboardType.Uri
    QuestionKind.PHONE -> KeyboardType.Phone
    else -> KeyboardType.Text
  }
  OutlinedTextField(
    value = text,
    onValueChange = {
      text = it
      onText(it)
    },
    label = { Text(label) },
    placeholder = q.placeholder?.let { p -> { Text(p) } },
    singleLine = q.kind != QuestionKind.MULTILINE,
    minLines = if (q.kind == QuestionKind.MULTILINE) 3 else 1,
    enabled = enabled,
    keyboardOptions = KeyboardOptions(keyboardType = keyboard),
    modifier = Modifier.fillMaxWidth().testTag("form.input.${q.id}"),
  )
}

@Composable
internal fun BooleanQuestion(id: String, label: String, value: Boolean?, enabled: Boolean, onChange: (Boolean?) -> Unit) {
  Column(modifier = Modifier.testTag("form.input.$id")) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    Row(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
      ChoiceRow(stringResource(R.string.form_yes), value == true, enabled, "form.choice.$id.yes") { onChange(true) }
      ChoiceRow(stringResource(R.string.form_no), value == false, enabled, "form.choice.$id.no") { onChange(false) }
      if (value != null && enabled) ClearButton(id) { onChange(null) }
    }
  }
}

@Composable
private fun ChoiceRow(text: String, selected: Boolean, enabled: Boolean, tag: String, onClick: () -> Unit) {
  Row(
    modifier = Modifier
      .selectable(selected = selected, enabled = enabled, role = Role.RadioButton, onClick = onClick)
      .testTag(tag),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    RadioButton(selected = selected, onClick = null, enabled = enabled)
    Text(text, modifier = Modifier.padding(start = 8.dp))
  }
}

@Composable
private fun ClearButton(id: String, onClick: () -> Unit) {
  TextButton(onClick = onClick, modifier = Modifier.testTag("form.clear.$id")) { Text(stringResource(R.string.form_clear)) }
}

@Composable
internal fun SelectOneQuestion(q: FormQuestion, label: String, selected: String, enabled: Boolean, onChange: (String?) -> Unit) {
  Column(modifier = Modifier.testTag("form.input.${q.id}")) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    if (q.dropdown) {
      var open by remember(q.id) { mutableStateOf(false) }
      val current = q.choices.firstOrNull { it.value == selected }?.label
      Box {
        OutlinedButton(onClick = { open = true }, enabled = enabled, modifier = Modifier.testTag("form.dropdown.${q.id}")) {
          Text(current ?: stringResource(R.string.form_choose))
        }
        DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
          for (c in q.choices) {
            DropdownMenuItem(
              text = { Text(c.label) },
              onClick = {
                open = false
                onChange(c.value)
              },
              modifier = Modifier.testTag("form.choice.${q.id}.${c.value}"),
            )
          }
        }
      }
    } else {
      for (c in q.choices) {
        ChoiceRow(c.label, c.value == selected, enabled, "form.choice.${q.id}.${c.value}") { onChange(c.value) }
      }
    }
    if (selected.isNotEmpty() && enabled) ClearButton(q.id) { onChange(null) }
  }
}

@Composable
internal fun SelectManyQuestion(q: FormQuestion, label: String, selected: List<String>, enabled: Boolean, onChange: (List<String>) -> Unit) {
  Column(modifier = Modifier.testTag("form.input.${q.id}")) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    for (c in q.choices) {
      val on = c.value in selected
      Row(
        modifier = Modifier
          .toggleable(
            value = on,
            enabled = enabled,
            role = Role.Checkbox,
            onValueChange = { checked ->
              // Keep the author's choice order, not the tap order.
              val next = q.choices.map { it.value }.filter { v -> if (v == c.value) checked else v in selected }
              onChange(next)
            },
          )
          .testTag("form.choice.${q.id}.${c.value}"),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Checkbox(checked = on, onCheckedChange = null, enabled = enabled)
        Text(c.label, modifier = Modifier.padding(start = 8.dp))
      }
    }
  }
}

@Composable
internal fun DateTimeQuestion(q: FormQuestion, label: String, value: String, enabled: Boolean, onChange: (JsonElement?) -> Unit) {
  val context = LocalContext.current
  val (datePart, timePart) = splitDateTime(q.kind, value)
  fun pickDate(then: (String) -> Unit) {
    val cal = Calendar.getInstance()
    val parts = datePart.split("-").mapNotNull { it.toIntOrNull() }
    val (y, m, d) = if (parts.size == 3) Triple(parts[0], parts[1] - 1, parts[2]) else
      Triple(cal.get(Calendar.YEAR), cal.get(Calendar.MONTH), cal.get(Calendar.DAY_OF_MONTH))
    DatePickerDialog(context, { _, yy, mm, dd -> then(AnswerCodec.date(yy, mm + 1, dd).let { AnswerCodec.toText(it) }) }, y, m, d).show()
  }
  fun pickTime(then: (String) -> Unit) {
    val cal = Calendar.getInstance()
    val parts = timePart.split(":").mapNotNull { it.toIntOrNull() }
    val (h, mi) = if (parts.size >= 2) parts[0] to parts[1] else cal.get(Calendar.HOUR_OF_DAY) to cal.get(Calendar.MINUTE)
    TimePickerDialog(context, { _, hh, mm -> then(AnswerCodec.toText(AnswerCodec.time(hh, mm))) }, h, mi, DateFormat.is24HourFormat(context)).show()
  }
  Column(modifier = Modifier.testTag("form.input.${q.id}")) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
      if (q.kind != QuestionKind.TIME) {
        OutlinedButton(
          enabled = enabled,
          modifier = Modifier.testTag("form.date.${q.id}"),
          onClick = {
            pickDate { d ->
              onChange(if (q.kind == QuestionKind.DATE) AnswerCodec.fromChoice(d) else AnswerCodec.dateTime(d, timePart.ifEmpty { "00:00" }))
            }
          },
        ) { Text(datePart.ifEmpty { stringResource(R.string.form_pick_date) }) }
      }
      if (q.kind != QuestionKind.DATE) {
        OutlinedButton(
          enabled = enabled,
          modifier = Modifier.testTag("form.time.${q.id}"),
          onClick = {
            pickTime { t ->
              onChange(if (q.kind == QuestionKind.TIME) AnswerCodec.fromChoice(t) else AnswerCodec.dateTime(datePart.ifEmpty { today() }, t))
            }
          },
        ) { Text(timePart.ifEmpty { stringResource(R.string.form_pick_time) }) }
      }
      if (value.isNotEmpty() && enabled) ClearButton(q.id) { onChange(null) }
    }
  }
}

private fun today(): String {
  val c = Calendar.getInstance()
  return AnswerCodec.toText(AnswerCodec.date(c.get(Calendar.YEAR), c.get(Calendar.MONTH) + 1, c.get(Calendar.DAY_OF_MONTH)))
}

/** Splits a stored value into its date and time parts for the buttons. */
internal fun splitDateTime(kind: QuestionKind, value: String): Pair<String, String> = when (kind) {
  QuestionKind.DATE -> value to ""
  QuestionKind.TIME -> "" to value.take(5)
  else -> value.substringBefore('T', "") to value.substringAfter('T', "").take(5)
}

@Composable
internal fun PhotoQuestion(
  id: String,
  label: String,
  blobIds: List<String>,
  enabled: Boolean,
  thumbnail: PhotoThumbnail,
  onAdd: () -> Unit,
  onRemove: (String) -> Unit,
) {
  Column(modifier = Modifier.testTag("form.input.$id"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    if (blobIds.isEmpty()) {
      Text(stringResource(R.string.form_no_photos), style = MaterialTheme.typography.bodySmall)
    } else {
      Text(stringResource(R.string.form_photo_count, blobIds.size), style = MaterialTheme.typography.bodySmall)
      Row(
        modifier = Modifier.horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        for (b in blobIds) {
          Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.testTag("form.photo.$id.$b")) {
            thumbnail(b)
            if (enabled) {
              TextButton(onClick = { onRemove(b) }) { Text(stringResource(R.string.form_remove_photo)) }
            }
          }
        }
      }
    }
    OutlinedButton(onClick = onAdd, enabled = enabled, modifier = Modifier.testTag("form.photo.add.$id")) {
      Text(stringResource(R.string.form_add_photo))
    }
  }
}

/** Stand-in tile until the camera lane supplies the real thumbnail. */
@Composable
internal fun DefaultPhotoThumbnail(blobId: String) {
  Surface(
    color = MaterialTheme.colorScheme.surfaceVariant,
    shape = MaterialTheme.shapes.small,
    modifier = Modifier.size(72.dp),
  ) {
    Box(contentAlignment = Alignment.Center) { Text(blobId.take(4), style = MaterialTheme.typography.labelSmall) }
  }
}
