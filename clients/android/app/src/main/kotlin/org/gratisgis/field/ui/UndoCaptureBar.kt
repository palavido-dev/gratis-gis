// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Spacing

/** Lifts the bar above the map's Add and capture buttons, which sit along the bottom edge. */
private val BAR_LIFT = androidx.compose.ui.unit.Dp(104f)

/**
 * A bar over the bottom of the app for a few seconds after a record is saved: "Saved" and Undo.
 * Undo throws the record away only while it is still waiting in the queue; once it has been sent
 * (or is being sent) the bar says so and does not touch it.
 */
@Composable
fun UndoCaptureBar(app: FieldApplication, modifier: Modifier = Modifier) {
  val capture by app.lastCapture.collectAsStateWithLifecycle()
  var tooLate by remember { mutableStateOf(false) }
  val scope = rememberCoroutineScope()
  // The shell going away (sign-out, the screen torn down) ends the chance to undo.
  DisposableEffect(app) { onDispose { app.lastCapture.value = null } }
  val current = capture ?: return
  // The window runs from the save, not from when the bar was composed: a screen rebuilt later shows nothing old.
  val left = FieldApplication.LastCapture.WINDOW_MS - (android.os.SystemClock.elapsedRealtime() - current.atMs)
  if (left <= 0) {
    LaunchedEffect(current) { if (app.lastCapture.value == current) app.lastCapture.value = null }
    return
  }
  LaunchedEffect(current) {
    tooLate = false
    delay(left)
    if (app.lastCapture.value == current) app.lastCapture.value = null
  }
  Surface(
    modifier = modifier.navigationBarsPadding().padding(start = Spacing.s16, end = Spacing.s16, bottom = BAR_LIFT).testTag("capture.saved_bar"),
    shape = MaterialTheme.shapes.medium,
    color = MaterialTheme.colorScheme.inverseSurface,
    contentColor = MaterialTheme.colorScheme.inverseOnSurface,
    tonalElevation = androidx.compose.ui.unit.Dp(6f),
  ) {
    Column(Modifier.semantics { liveRegion = LiveRegionMode.Polite }) {
    Row(
      Modifier.padding(start = Spacing.s16, end = Spacing.s8),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
    ) {
      Text(
        stringResource(if (tooLate) R.string.undo_capture_too_late else R.string.undo_capture_saved),
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.padding(vertical = Spacing.s12),
      )
      if (!tooLate) {
        TextButton(
          onClick = { scope.launch { if (!app.undoLastCapture()) tooLate = true } },
          modifier = Modifier.testTag("capture.undo_save"),
        ) {
          Text(stringResource(R.string.undo_capture_action), color = MaterialTheme.colorScheme.inversePrimary)
        }
      }
    }
    if (current.leftBlank.isNotEmpty() && !tooLate) {
      Text(
        stringResource(R.string.undo_capture_left_blank, current.leftBlank.joinToString(", ")),
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.padding(start = Spacing.s16, end = Spacing.s16, bottom = Spacing.s12).testTag("capture.left_blank"),
      )
    }
    }
  }
}

