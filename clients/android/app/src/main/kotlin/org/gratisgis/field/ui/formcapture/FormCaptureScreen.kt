// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.feature.forms.ui.FormCallbacks
import org.gratisgis.field.feature.forms.ui.FormScreenContent

/**
 * Screen `1f`. [onTakePhoto] is the camera lane's entry point, wired
 * here so `:feature:forms` never depends on `:feature:camera`: it
 * receives the question key and, once the photo exists, the camera
 * lane calls `viewModel.addPhoto(questionKey, blobId)`. Until that lane
 * merges the default does nothing.
 */
@Composable
fun FormCaptureScreen(
  viewModel: FormCaptureViewModel,
  onBack: () -> Unit,
  onSubmitted: () -> Unit,
  modifier: Modifier = Modifier,
  onTakePhoto: (questionKey: String) -> Unit = {},
) {
  val s by viewModel.state.collectAsStateWithLifecycle()
  FormScreenContent(
    title = s.layerLabel,
    model = s.model,
    snapshot = s.snapshot,
    callbacks = FormCallbacks(
      onAnswer = viewModel::setAnswer,
      onTakePhoto = onTakePhoto,
      onRemovePhoto = viewModel::removePhoto,
    ),
    busy = s.busy,
    message = s.message,
    drainOnly = s.drainOnly,
    onBack = onBack,
    onSaveDraft = viewModel::saveDraft,
    onSubmit = { viewModel.submit(onSubmitted) },
    modifier = modifier,
  )
}
