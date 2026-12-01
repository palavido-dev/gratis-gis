// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.forms.ui.FormCallbacks
import org.gratisgis.field.feature.forms.ui.FormScreenContent

/**
 * Screen `1f`. [onTakePhoto] opens the camera for a photo question,
 * wired here so `:feature:forms` never depends on `:feature:camera`:
 * the form calls it with the question key, `:app` pushes the camera
 * with the record's target, and the photos come back through the
 * camera's result holder (see [FormCaptureViewModel]).
 */
@Composable
fun FormCaptureScreen(
  viewModel: FormCaptureViewModel,
  onBack: () -> Unit,
  onSubmitted: () -> Unit,
  modifier: Modifier = Modifier,
  onTakePhoto: (PhotoTarget) -> Unit = {},
  onDiscard: (() -> Unit)? = null,
) {
  val s by viewModel.state.collectAsStateWithLifecycle()
  FormScreenContent(
    title = s.layerLabel,
    model = s.model,
    snapshot = s.snapshot,
    callbacks = FormCallbacks(
      onAnswer = viewModel::setAnswer,
      onTakePhoto = { question -> onTakePhoto(viewModel.photoTarget(question)) },
      onRemovePhoto = viewModel::removePhoto,
    ),
    busy = s.busy,
    message = s.message,
    drainOnly = s.drainOnly,
    onBack = onBack,
    onSaveDraft = viewModel::saveDraft,
    onSubmit = { viewModel.submit(onSubmitted) },
    modifier = modifier,
    onDiscard = onDiscard,
  )
}
