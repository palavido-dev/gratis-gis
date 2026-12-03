// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.FormModel

/**
 * The whole form screen (design `1f`): title, the questions, and the
 * Save draft and Submit buttons. [message] is shown above the buttons;
 * [drainOnly] replaces the questions with it for a form this build's
 * engine is too old to evaluate.
 */
@Composable
fun FormScreenContent(
  title: String,
  model: FormModel?,
  snapshot: FormSnapshot,
  callbacks: FormCallbacks,
  busy: Boolean,
  message: String?,
  drainOnly: Boolean,
  onBack: () -> Unit,
  onSaveDraft: () -> Unit,
  onSubmit: () -> Unit,
  modifier: Modifier = Modifier,
  photoThumbnail: PhotoThumbnail = { DefaultPhotoThumbnail(it) },
  /** Throws the record away (the caller confirms). Null hides the button. */
  onDiscard: (() -> Unit)? = null,
  /** False for a record that already exists: there is no draft of an edit. */
  showSaveDraft: Boolean = true,
  /** The submit button's text; null for "Submit". */
  submitLabel: String? = null,
) {
  Column(modifier = modifier.fillMaxSize().safeDrawingPadding().imePadding().testTag("screen.form")) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
      TextButton(onClick = onBack, modifier = Modifier.testTag("form.back")) { Text(stringResource(R.string.form_back)) }
      Text(title, style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(start = 8.dp).weight(1f))
      if (onDiscard != null && !drainOnly) {
        TextButton(onClick = onDiscard, modifier = Modifier.testTag("form.discard")) { Text(stringResource(R.string.form_discard)) }
      }
    }
    if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    Column(
      modifier = Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 8.dp),
      verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
      if (drainOnly) {
        Text(message.orEmpty(), style = MaterialTheme.typography.bodyLarge, modifier = Modifier.testTag("form.drain_only"))
      } else if (model != null) {
        FormContent(model.questions, snapshot, callbacks, photoThumbnail = photoThumbnail)
      }
    }
    if (!drainOnly) {
      if (message != null) {
        Text(
          message,
          color = MaterialTheme.colorScheme.error,
          style = MaterialTheme.typography.bodySmall,
          modifier = Modifier.padding(horizontal = 24.dp).testTag("form.message"),
        )
      }
      Row(
        modifier = Modifier.fillMaxWidth().padding(24.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        if (showSaveDraft) {
          OutlinedButton(onClick = onSaveDraft, enabled = !busy && model != null, modifier = Modifier.testTag("form.save_draft")) {
            Text(stringResource(R.string.form_save_draft))
          }
        }
        Button(onClick = onSubmit, enabled = !busy && model != null, modifier = Modifier.testTag("form.submit")) {
          Text(submitLabel ?: stringResource(R.string.form_submit))
        }
      }
    }
  }
}
