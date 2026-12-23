// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.gratisgis.field.feature.forms.FormReadout
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind

/**
 * A consent question: the author's text, then a box that says "I agree". Ticking it stores when it was
 * ticked (the web does the same), and the date shows beside the words. The text is shown whole, never cut,
 * since agreeing to text you could not read is no agreement.
 */
@Composable
internal fun AcknowledgeQuestion(
  q: FormQuestion,
  path: String,
  label: String,
  checked: Boolean,
  at: String?,
  enabled: Boolean,
  /** The new state, and the words that were on screen: the author's text and the words beside the box. */
  onChange: (Boolean, String?, String) -> Unit,
) {
  val agree = q.agreeLabel?.takeIf { it.isNotBlank() } ?: stringResource(R.string.form_agree_default)
  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text(label, style = questionLabelStyle())
    q.body?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("form.ack.body.$path")) }
    Row(
      modifier = Modifier
        .fillMaxWidth()
        .heightIn(min = 56.dp)
        .toggleable(value = checked, enabled = enabled, role = Role.Checkbox, onValueChange = { onChange(it, q.body, agree) })
        .testTag("form.input.$path"),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Checkbox(checked = checked, onCheckedChange = null, enabled = enabled)
      Column(Modifier.padding(start = 8.dp)) {
        Text(agree, style = MaterialTheme.typography.bodyLarge)
        if (checked && at != null) Text(tickedAtText(at), style = MaterialTheme.typography.bodySmall)
      }
    }
  }
}

/** When the box was ticked, in the phone's own time zone and language (the stored text is UTC). Unreadable text is shown as stored. */
internal fun tickedAtText(
  at: String,
  zone: java.time.ZoneId = java.time.ZoneId.systemDefault(),
  locale: java.util.Locale = java.util.Locale.getDefault(),
): String {
  val instant = runCatching { java.time.Instant.parse(at) }.getOrNull() ?: return at
  return java.time.format.DateTimeFormatter
    .ofLocalizedDateTime(java.time.format.FormatStyle.MEDIUM, java.time.format.FormatStyle.SHORT)
    .withLocale(locale)
    .format(instant.atZone(zone))
}

/** The shown parts of a name or address question, in the order the web lays them out. */
internal fun partsFor(q: FormQuestion): List<String> {
  val order = if (q.kind == QuestionKind.NAME) FormReadout.NAME_ORDER else FormReadout.ADDRESS_ORDER
  val asked = q.components.ifEmpty { if (q.kind == QuestionKind.NAME) listOf("first", "last") else FormReadout.ADDRESS_ORDER }
  // The author's order is kept: the web draws the parts in the order they were listed.
  return asked.filter { it in order }
}

/** A name or an address: one box per part. Empty parts are left out of the answer; no parts means no answer. */
@Composable
internal fun PartsQuestion(
  q: FormQuestion,
  path: String,
  label: String,
  value: Map<String, String>,
  enabled: Boolean,
  onChange: (Map<String, String>) -> Unit,
) {
  // The boxes keep their own text: the engine round trip is asynchronous, and a box fed from it drops
  // keystrokes. They follow the stored answer only when it changed under them (an entry removed above).
  var local by remember(path) { mutableStateOf(value) }
  LaunchedEffect(value) { if (value != local.filterValues { it.isNotEmpty() }) local = value }
  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text(label, style = questionLabelStyle())
    for (part in partsFor(q)) {
      val name = partLabel(part)
      OutlinedTextField(
        value = local[part].orEmpty(),
        onValueChange = {
          local = local + (part to it)
          onChange(local)
        },
        label = { Text(name) },
        textStyle = MaterialTheme.typography.bodyLarge.copy(fontSize = 17.sp),
        singleLine = true,
        enabled = enabled,
        keyboardOptions = KeyboardOptions(
          capitalization = KeyboardCapitalization.Words,
          keyboardType = KeyboardType.Text,
        ),
        modifier = Modifier.fillMaxWidth().testTag("form.input.$path.$part").semantics { contentDescription = "$label, $name" },
      )
    }
  }
}

@Composable
private fun partLabel(part: String): String = when (part) {
  "prefix" -> stringResource(R.string.form_name_prefix)
  "first" -> stringResource(R.string.form_name_first)
  "middle" -> stringResource(R.string.form_name_middle)
  "last" -> stringResource(R.string.form_name_last)
  "suffix" -> stringResource(R.string.form_name_suffix)
  "street1" -> stringResource(R.string.form_address_street1)
  "street2" -> stringResource(R.string.form_address_street2)
  "city" -> stringResource(R.string.form_address_city)
  "region" -> stringResource(R.string.form_address_region)
  "postal" -> stringResource(R.string.form_address_postal)
  "country" -> stringResource(R.string.form_address_country)
  else -> part
}
