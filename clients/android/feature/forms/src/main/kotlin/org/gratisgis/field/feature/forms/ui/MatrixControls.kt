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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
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
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.FormQuestion

/**
 * A grid with one choice per row, as the web draws it on a phone: a card for each row with the row's label and the
 * columns as radio choices. The answer is an object of row id to the chosen column's value. Rows the person never
 * touched are absent; "Clear" takes a row's value out (not offered where every row is required). A row the form no
 * longer has stays in the answer exactly as it is.
 */
@Composable
internal fun MatrixSingleQuestion(q: FormQuestion, path: String, label: String, stored: Map<String, JsonElement>, enabled: Boolean, onChange: (Map<String, JsonElement>) -> Unit) {
  Column(modifier = Modifier.testTag("form.input.$path")) {
    Text(label, style = questionLabelStyle())
    for (row in q.rows) {
      val picked = (stored[row.id] as? JsonPrimitive)?.contentOrNull
      MatrixRowCard(path, row.id, row.label, hasValue = picked != null, clearable = enabled && !q.perRowRequired) { onChange(stored - row.id) }
      Column(modifier = Modifier.padding(top = 4.dp)) {
        for (c in q.columns) {
          val on = picked == c.value
          Row(
            modifier = Modifier
              .fillMaxWidth()
              .heightIn(min = 48.dp)
              .selectable(selected = on, enabled = enabled, role = Role.RadioButton, onClick = { onChange(stored + (row.id to JsonPrimitive(c.value))) })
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
internal fun MatrixRatingQuestion(q: FormQuestion, path: String, label: String, stored: Map<String, JsonElement>, enabled: Boolean, onChange: (Map<String, JsonElement>) -> Unit) {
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
      MatrixRowCard(path, row.id, row.label, hasValue = stored[row.id] != null, clearable = enabled && !q.perRowRequired) { onChange(stored - row.id) }
      Row(Modifier.horizontalScroll(rememberScrollState()).testTag("form.matrix.rating.$path.${row.id}")) {
        for (n in 1..max) {
          val on = n <= cur
          val desc = "${row.label}: ${stringResource(R.string.form_scale_point, n, max)}"
          Box(
            modifier = Modifier
              .size(48.dp)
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

/** A row's title, with its "Clear" when the row has a value that may be taken out. */
@Composable
private fun MatrixRowCard(path: String, rowId: String, rowLabel: String, hasValue: Boolean, clearable: Boolean, onClear: () -> Unit) {
  Row(
    modifier = Modifier.fillMaxWidth().padding(top = 12.dp).testTag("form.matrix.row.$path.$rowId"),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.SpaceBetween,
  ) {
    Text(rowLabel, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
    if (hasValue && clearable) {
      val describe = stringResource(R.string.form_matrix_clear_row, rowLabel)
      TextButton(onClick = onClear, modifier = Modifier.semantics { contentDescription = describe }.testTag("form.matrix.clear.$path.$rowId")) {
        Text(stringResource(R.string.form_clear))
      }
    }
  }
}
