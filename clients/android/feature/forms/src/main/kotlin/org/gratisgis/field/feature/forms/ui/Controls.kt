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
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.sp
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonElement
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.feature.forms.model.FormChoice
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind
import java.util.Calendar

/** Question labels read at 15sp semibold, large enough to take in at a glance in the sun. */
@Composable
internal fun questionLabelStyle(): TextStyle =
  MaterialTheme.typography.labelLarge.copy(fontSize = 15.sp, fontWeight = FontWeight.SemiBold)

/** The height of a choice row: a thumb or a glove can hit it. */
private val ChoiceRowHeight = 52.dp

/** Date and time buttons are as tall as the footer buttons, so a glove can hit them. */
private val DateButtonHeight = 56.dp

@Composable
internal fun TextQuestion(
  q: FormQuestion,
  path: String,
  label: String,
  shown: String,
  raw: String?,
  enabled: Boolean,
  onText: (String) -> Unit,
) {
  // The box keeps its own text: the engine round trip is asynchronous,
  // and a controlled field fed from it drops keystrokes.
  var text by remember(path) { mutableStateOf(raw ?: shown) }
  // An answer changed from outside (an entry above it was removed, a
  // calculation) while no typed text is held: follow it.
  LaunchedEffect(raw, shown) { if (raw == null && text != shown) text = shown }
  val keyboard = when (q.kind) {
    QuestionKind.INTEGER -> KeyboardType.Number
    QuestionKind.NUMBER -> KeyboardType.Decimal
    QuestionKind.EMAIL -> KeyboardType.Email
    QuestionKind.URL -> KeyboardType.Uri
    QuestionKind.PHONE -> KeyboardType.Phone
    else -> KeyboardType.Text
  }
  // A small whole-number range gets minus and plus buttons beside the box: a thumb or a glove can
  // hit 56dp, and no keyboard has to open. The box stays, so a value can still be typed.
  val lo = q.min
  val hi = q.max
  val steps = if (q.kind == QuestionKind.INTEGER && lo != null && hi != null && hi - lo in 1.0..100.0) lo.toInt()..hi.toInt() else null
  fun step(by: Int) {
    if (steps == null) return
    val current = text.trim().toIntOrNull()
    val next = when {
      current == null -> if (by > 0) steps.first else steps.last
      else -> (current + by).coerceIn(steps.first, steps.last)
    }
    text = next.toString()
    onText(text)
  }
  val box: @Composable (Modifier) -> Unit = { m ->
    OutlinedTextField(
      value = text,
      onValueChange = {
        text = it
        onText(it)
      },
      textStyle = MaterialTheme.typography.bodyLarge.copy(fontSize = 17.sp),
      placeholder = q.placeholder?.let { p -> { Text(p) } },
      singleLine = q.kind != QuestionKind.MULTILINE,
      minLines = if (q.kind == QuestionKind.MULTILINE) 3 else 1,
      enabled = enabled,
      keyboardOptions = KeyboardOptions(keyboardType = keyboard),
      modifier = m.testTag("form.input.$path").semantics { contentDescription = label },
    )
  }
  // The label sits above the box, in the same style as every other question, so it stays readable
  // while a value is typed and does not shrink to a floating caption.
  Column {
    Text(label, style = questionLabelStyle(), modifier = Modifier.padding(bottom = 4.dp))
    TextControl(steps, box, enabled, ::step, path)
  }
}

@Composable
private fun TextControl(steps: IntRange?, box: @Composable (Modifier) -> Unit, enabled: Boolean, step: (Int) -> Unit, path: String) {
  if (steps == null) {
    box(Modifier.fillMaxWidth())
  } else {
    val decrease = stringResource(R.string.form_decrease)
    val increase = stringResource(R.string.form_increase)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
      OutlinedButton(
        onClick = { step(-1) },
        enabled = enabled,
        modifier = Modifier.size(56.dp).testTag("form.stepper.dec.$path").semantics { contentDescription = decrease },
        contentPadding = PaddingValues(0.dp),
      ) { Text("−", style = MaterialTheme.typography.titleLarge) }
      box(Modifier.weight(1f))
      OutlinedButton(
        onClick = { step(1) },
        enabled = enabled,
        modifier = Modifier.size(56.dp).testTag("form.stepper.inc.$path").semantics { contentDescription = increase },
        contentPadding = PaddingValues(0.dp),
      ) { Text("+", style = MaterialTheme.typography.titleLarge) }
    }
  }
}

@Composable
internal fun BooleanQuestion(id: String, label: String, value: Boolean?, enabled: Boolean, onChange: (Boolean?) -> Unit) {
  Column(modifier = Modifier.testTag("form.input.$id")) {
    Text(label, style = questionLabelStyle())
    Row(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
      ChoiceRow(stringResource(R.string.form_yes), value == true, enabled, "form.choice.$id.yes", Modifier.weight(1f)) { onChange(true) }
      ChoiceRow(stringResource(R.string.form_no), value == false, enabled, "form.choice.$id.no", Modifier.weight(1f)) { onChange(false) }
    }
    // Under the halves, not in the row: a Clear that joined the row shrank both halves and moved the
    // other answer out from under the thumb.
    if (value != null && enabled) ClearButton(id) { onChange(null) }
  }
}

@Composable
private fun ChoiceRow(text: String, selected: Boolean, enabled: Boolean, tag: String, modifier: Modifier = Modifier, onClick: () -> Unit) {
  Row(
    modifier = modifier
      .heightIn(min = ChoiceRowHeight)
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
internal fun SelectOneQuestion(q: FormQuestion, path: String, label: String, selected: String, enabled: Boolean, onChange: (String?) -> Unit) {
  Column(modifier = Modifier.testTag("form.input.${path}")) {
    Text(label, style = questionLabelStyle())
    if (q.dropdown) {
      var open by remember(path) { mutableStateOf(false) }
      val current = q.choices.firstOrNull { it.value == selected }?.label
      OutlinedButton(
        onClick = { open = true },
        enabled = enabled,
        modifier = Modifier.fillMaxWidth().heightIn(min = ChoiceRowHeight).testTag("form.dropdown.${path}"),
      ) {
        Text(current ?: stringResource(R.string.form_choose))
      }
      if (open) {
        ChoicePicker(label, q.choices, selected, path, onDismiss = { open = false }) { value ->
          open = false
          onChange(value)
        }
      }
    } else {
      for (c in q.choices) {
        ChoiceRow(c.label, c.value == selected, enabled, "form.choice.${path}.${c.value}", Modifier.fillMaxWidth()) { onChange(c.value) }
      }
    }
    if (selected.isNotEmpty() && enabled) ClearButton(path) { onChange(null) }
  }
}

/**
 * The list of a long choice question as a bottom sheet of 52dp rows (a small menu is hard to hit with
 * gloves), with a search box when the list is long. Rows keep the `form.choice` tags the menu had.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChoicePicker(
  title: String,
  choices: List<FormChoice>,
  selected: String,
  path: String,
  onDismiss: () -> Unit,
  onPick: (String) -> Unit,
) {
  var query by remember(path) { mutableStateOf("") }
  val shown = if (query.isBlank()) choices else choices.filter { it.label.contains(query.trim(), ignoreCase = true) }
  ModalBottomSheet(onDismissRequest = onDismiss) {
    // imePadding lifts the list clear of the keyboard, so the results of a search stay in view.
    Column(Modifier.padding(horizontal = 16.dp).imePadding()) {
      Text(title, style = questionLabelStyle(), modifier = Modifier.padding(bottom = 8.dp))
      if (choices.size > 7) {
        OutlinedTextField(
          value = query,
          onValueChange = { query = it },
          singleLine = true,
          placeholder = { Text(stringResource(R.string.form_search)) },
          modifier = Modifier.fillMaxWidth().testTag("form.picker.search.$path"),
        )
      }
      // Lazy, so a list of a thousand places costs only the rows on screen.
      LazyColumn(Modifier.heightIn(max = 420.dp).padding(bottom = 16.dp)) {
        // Keyed by position: an author can repeat a value, and a repeated key would crash the list.
        itemsIndexed(shown, key = { i, _ -> i }) { _, c ->
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .heightIn(min = ChoiceRowHeight)
              .selectable(selected = c.value == selected, role = Role.RadioButton, onClick = { onPick(c.value) })
              .testTag("form.choice.${path}.${c.value}"),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            RadioButton(selected = c.value == selected, onClick = null)
            Text(c.label, modifier = Modifier.padding(start = 8.dp))
          }
        }
      }
    }
  }
}

@Composable
internal fun SelectManyQuestion(q: FormQuestion, path: String, label: String, selected: List<String>, enabled: Boolean, onChange: (List<String>) -> Unit) {
  Column(modifier = Modifier.testTag("form.input.${path}")) {
    Text(label, style = questionLabelStyle())
    for (c in q.choices) {
      val on = c.value in selected
      Row(
        modifier = Modifier
          .fillMaxWidth()
          .heightIn(min = ChoiceRowHeight)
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
          .testTag("form.choice.${path}.${c.value}"),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Checkbox(checked = on, onCheckedChange = null, enabled = enabled)
        Text(c.label, modifier = Modifier.padding(start = 8.dp))
      }
    }
  }
}

@Composable
internal fun DateTimeQuestion(q: FormQuestion, path: String, label: String, value: String, enabled: Boolean, onChange: (JsonElement?) -> Unit) {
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
  // TalkBack reads a button's own text; "Pick a date" alone does not say which question it is for.
  val dateSays = stringResource(R.string.form_date_a11y, label, datePart.ifEmpty { stringResource(R.string.form_pick_date) })
  val timeSays = stringResource(R.string.form_time_a11y, label, timePart.ifEmpty { stringResource(R.string.form_pick_time) })
  Column(modifier = Modifier.testTag("form.input.${path}")) {
    Text(label, style = questionLabelStyle())
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
      if (q.kind != QuestionKind.TIME) {
        OutlinedButton(
          enabled = enabled,
          modifier = Modifier.weight(1f).heightIn(min = DateButtonHeight).semantics { contentDescription = dateSays }.testTag("form.date.${path}"),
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
          modifier = Modifier.weight(1f).heightIn(min = DateButtonHeight).semantics { contentDescription = timeSays }.testTag("form.time.${path}"),
          onClick = {
            pickTime { t ->
              onChange(if (q.kind == QuestionKind.TIME) AnswerCodec.fromChoice(t) else AnswerCodec.dateTime(datePart.ifEmpty { today() }, t))
            }
          },
        ) { Text(timePart.ifEmpty { stringResource(R.string.form_pick_time) }) }
      }
    }
    // Under the row, like Yes and No: a Clear that joined the row shrank both buttons and moved them.
    if (value.isNotEmpty() && enabled) ClearButton(path) { onChange(null) }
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
