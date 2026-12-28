// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.FormQuestion

/**
 * A grid with one choice per row, as the web draws it on a phone: a card for each row with the row's label and the
 * columns as radio choices. The answer is an object of row id to the chosen column's value. Rows the person never
 * touched are absent; "Clear" takes a row's value out (not offered where every row is required). A row the form no
 * longer has stays in the answer exactly as it is. [showMissing] marks the rows still to answer once the form has
 * complained.
 */
@Composable
internal fun MatrixSingleQuestion(
  q: FormQuestion,
  path: String,
  label: String,
  stored: Map<String, JsonElement>,
  enabled: Boolean,
  showMissing: Boolean,
  onChange: (Map<String, JsonElement>) -> Unit,
) {
  Column(modifier = Modifier.testTag("form.input.$path")) {
    Text(label, style = questionLabelStyle())
    for (row in q.rows) {
      val picked = (stored[row.id] as? JsonPrimitive)?.contentOrNull
      val gone = picked?.takeIf { v -> q.columns.none { it.value == v } }
      MatrixRowCard(path, row.id, row.label, hasValue = picked != null, clearable = enabled && !q.perRowRequired, missing = showMissing && q.perRowRequired && picked == null) {
        onChange(stored - row.id)
      }
      gone?.let { GoneNote(path, row.id, it) }
      Column(modifier = Modifier.padding(top = 4.dp).selectableGroup()) {
        for (c in q.columns) {
          val on = picked == c.value
          // A screen reader hears the row with each choice, since every row offers the same columns.
          val spoken = "${row.label}: ${c.label}"
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .heightIn(min = 48.dp)
              .selectable(selected = on, enabled = enabled, role = Role.RadioButton, onClick = { onChange(stored + (row.id to JsonPrimitive(c.value))) })
              .semantics { contentDescription = spoken }
              .testTag("form.matrix.cell.$path.${row.id}.${c.value}"),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            RadioButton(selected = on, onClick = null, enabled = enabled)
            Text(c.label, modifier = Modifier.padding(start = 8.dp))
          }
        }
      }
    }
  }
}

/**
 * A grid with one rating per row (stars, hearts or thumbs, the question's own number of them). The answer is an object
 * of row id to a whole number from 1 up.
 */
@Composable
internal fun MatrixRatingQuestion(
  q: FormQuestion,
  path: String,
  label: String,
  stored: Map<String, JsonElement>,
  enabled: Boolean,
  showMissing: Boolean,
  onChange: (Map<String, JsonElement>) -> Unit,
) {
  val max = (q.max?.toInt() ?: 5).coerceIn(1, 10)
  val glyph = when (q.shape) {
    "heart" -> "\u2665"
    "thumb" -> "\uD83D\uDC4D"
    else -> "\u2605"
  }
  Column(modifier = Modifier.testTag("form.input.$path")) {
    Text(label, style = questionLabelStyle())
    for (row in q.rows) {
      val cur = (stored[row.id] as? JsonPrimitive)?.contentOrNull?.toDoubleOrNull()?.toInt() ?: 0
      MatrixRowCard(path, row.id, row.label, hasValue = stored[row.id] != null, clearable = enabled && !q.perRowRequired, missing = showMissing && q.perRowRequired && stored[row.id] == null) {
        onChange(stored - row.id)
      }
      Row(Modifier.horizontalScroll(rememberScrollState()).testTag("form.matrix.rating.$path.${row.id}")) {
        for (n in 1..max) {
          val on = n <= cur
          val desc = "${row.label}: ${stringResource(R.string.form_scale_point, n, max)}"
          Box(
            modifier = Modifier
              // At the largest text sizes the glyph grows, so the box grows with it rather than clipping it.
              .sizeIn(minWidth = 48.dp, minHeight = 48.dp)
              .selectable(selected = n == cur, enabled = enabled, role = Role.RadioButton, onClick = { onChange(stored + (row.id to JsonPrimitive(n))) })
              .semantics { contentDescription = desc }
              .testTag("form.matrix.star.$path.${row.id}.$n"),
            contentAlignment = Alignment.Center,
          ) {
            Text(
              glyph,
              fontSize = 28.sp,
              color = if (on) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
              modifier = Modifier.alpha(if (on) 1f else 0.4f),
            )
          }
        }
      }
    }
  }
}

/**
 * A grid with several choices per row: each row is a card of checkboxes. The answer is row id to the list of chosen
 * column values in the order they were chosen (as the web does); a row with none left is taken out, and the last one
 * leaves `{}`. A row that is at its maximum stops offering the unchosen columns. A saved column the form no longer
 * offers stays in the list and is named.
 */
@Composable
internal fun MatrixMultiQuestion(
  q: FormQuestion,
  path: String,
  label: String,
  stored: Map<String, JsonElement>,
  enabled: Boolean,
  onChange: (Map<String, JsonElement>) -> Unit,
) {
  Column(modifier = Modifier.testTag("form.input.$path")) {
    Text(label, style = questionLabelStyle())
    for (row in q.rows) {
      val chosen = ((stored[row.id] as? JsonArray).orEmpty()).mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
      val gone = chosen.filter { v -> q.columns.none { it.value == v } }
      MatrixRowCard(path, row.id, row.label, hasValue = chosen.isNotEmpty(), clearable = enabled, missing = false) { onChange(stored - row.id) }
      if (gone.isNotEmpty()) GoneNote(path, row.id, gone.joinToString(", "))
      val full = q.perRowMax?.let { chosen.size >= it } == true
      Column(modifier = Modifier.padding(top = 4.dp)) {
        for (c in q.columns) {
          val on = c.value in chosen
          val spoken = "${row.label}: ${c.label}"
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .heightIn(min = 48.dp)
              .toggleable(
                value = on,
                enabled = enabled && (on || !full),
                role = Role.Checkbox,
                onValueChange = {
                  val next = if (on) chosen - c.value else chosen + c.value
                  onChange(if (next.isEmpty()) stored - row.id else stored + (row.id to JsonArray(next.map { JsonPrimitive(it) })))
                },
              )
              .semantics { contentDescription = spoken }
              .testTag("form.matrix.cell.$path.${row.id}.${c.value}"),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Checkbox(checked = on, onCheckedChange = null, enabled = enabled && (on || !full))
            Text(c.label, modifier = Modifier.padding(start = 8.dp))
          }
        }
      }
    }
  }
}

/**
 * A grid with a dropdown for each column of each row. The answer is row id to an object of column value to the chosen
 * value; a column left unset has no key, a row with nothing is taken out, and the last one leaves `{}`. Other keys in a
 * row (a column the form no longer has) stay exactly as they were.
 */
@Composable
internal fun MatrixDropdownQuestion(
  q: FormQuestion,
  path: String,
  label: String,
  stored: Map<String, JsonElement>,
  enabled: Boolean,
  onChange: (Map<String, JsonElement>) -> Unit,
) {
  fun setCell(row: String, col: String, choice: String?) {
    val cells = ((stored[row] as? JsonObject).orEmpty()).toMutableMap()
    if (choice == null) cells.remove(col) else cells[col] = JsonPrimitive(choice)
    onChange(if (cells.isEmpty()) stored - row else stored + (row to JsonObject(cells)))
  }
  Column(modifier = Modifier.testTag("form.input.$path")) {
    Text(label, style = questionLabelStyle())
    for (row in q.rows) {
      val cells = (stored[row.id] as? JsonObject).orEmpty()
      MatrixRowCard(path, row.id, row.label, hasValue = cells.isNotEmpty(), clearable = enabled, missing = false) { onChange(stored - row.id) }
      for (c in q.columns) {
        val picked = (cells[c.value] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() }
        val known = picked?.let { v -> c.choices.firstOrNull { it.value == v } }
        val shown = when {
          picked == null -> stringResource(R.string.form_choose)
          known != null -> known.label
          else -> stringResource(R.string.form_matrix_gone, picked)
        }
        var open by remember(path, row.id, c.value) { mutableStateOf(false) }
        val spoken = "${row.label}, ${c.label}: $shown"
        Column(modifier = Modifier.fillMaxWidth().padding(top = 4.dp)) {
          Text(c.label, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
          Box {
            OutlinedButton(
              onClick = { open = true },
              enabled = enabled,
              modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).semantics { contentDescription = spoken }.testTag("form.matrix.drop.$path.${row.id}.${c.value}"),
            ) { Text(shown, modifier = Modifier.fillMaxWidth()) }
            DropdownMenu(expanded = open, onDismissRequest = { open = false }) {
              if (picked != null) {
                DropdownMenuItem(
                  text = { Text(stringResource(R.string.form_clear)) },
                  onClick = { open = false; setCell(row.id, c.value, null) },
                  modifier = Modifier.testTag("form.matrix.drop.none.$path.${row.id}.${c.value}"),
                )
              }
              for (ch in c.choices) {
                DropdownMenuItem(
                  text = { Text(ch.label) },
                  onClick = { open = false; setCell(row.id, c.value, ch.value) },
                  modifier = Modifier.testTag("form.matrix.drop.item.$path.${row.id}.${c.value}.${ch.value}"),
                )
              }
            }
          }
        }
      }
    }
  }
}

/** A row's title, with "Required" while it is still to answer and its "Clear" when the row has a value that may be taken out. */
@Composable
private fun MatrixRowCard(path: String, rowId: String, rowLabel: String, hasValue: Boolean, clearable: Boolean, missing: Boolean, onClear: () -> Unit) {
  Row(
    modifier = Modifier.fillMaxWidth().padding(top = 12.dp).testTag("form.matrix.row.$path.$rowId"),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.SpaceBetween,
  ) {
    Column(modifier = Modifier.weight(1f)) {
      Text(rowLabel, style = MaterialTheme.typography.titleSmall)
      if (missing) {
        Text(
          stringResource(R.string.form_required),
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.error,
          modifier = Modifier.testTag("form.matrix.missing.$path.$rowId"),
        )
      }
    }
    if (hasValue && clearable) {
      val describe = stringResource(R.string.form_matrix_clear_row, rowLabel)
      TextButton(onClick = onClear, modifier = Modifier.semantics { contentDescription = describe }.testTag("form.matrix.clear.$path.$rowId")) {
        Text(stringResource(R.string.form_clear))
      }
    }
  }
}

/** Names a saved answer the form no longer offers, so a row with no choice marked does not look unanswered. */
@Composable
private fun GoneNote(path: String, rowId: String, saved: String) {
  Text(
    stringResource(R.string.form_matrix_gone, saved),
    style = MaterialTheme.typography.bodySmall,
    color = MaterialTheme.colorScheme.onSurfaceVariant,
    modifier = Modifier.testTag("form.matrix.gone.$path.$rowId"),
  )
}
