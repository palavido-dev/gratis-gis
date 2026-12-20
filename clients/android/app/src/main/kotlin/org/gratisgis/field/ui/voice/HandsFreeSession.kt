// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.voice

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.feature.capture.CaptureNotice
import org.gratisgis.field.feature.capture.CaptureTemplate
import org.gratisgis.field.feature.capture.CaptureViewModel
import org.gratisgis.field.feature.forms.voice.Cue
import org.gratisgis.field.feature.forms.voice.SpeechStatus
import org.gratisgis.field.feature.forms.voice.VoiceCommand
import org.gratisgis.field.feature.forms.voice.VoiceMic
import org.gratisgis.field.feature.forms.voice.VoiceParser
import org.gratisgis.field.feature.forms.voice.VoiceResult
import org.gratisgis.field.feature.forms.voice.VoiceVocabulary
import org.gratisgis.field.feature.forms.voice.rememberVoiceMic
import org.gratisgis.field.feature.forms.R as FormsR
import org.gratisgis.field.feature.map.GeometryKind

/**
 * The map's hands-free voice session: while it is on, "point" drops a point of the chosen layer at the GPS fix and
 * opens its form, where the values are spoken; "done" saves it, and saying "point" again saves it and drops the next.
 * The microphone belongs to the session, so listening carries on from one form to the next.
 */
@Stable
class HandsFreeState(val mic: VoiceMic) {
  var on by mutableStateOf(false)
    private set

  /** The point layer (or class) each "point" adds to. */
  var template by mutableStateOf<CaptureTemplate?>(null)
    private set

  /** Set by a form that was told "point": the next point is dropped once that form has closed. */
  var wantPoint by mutableStateOf(false)

  /** The session was asked for on a collection with several layers: the next layer picked is the session's. */
  var awaitingPick by mutableStateOf(false)

  fun begin(chosen: CaptureTemplate) {
    template = chosen
    awaitingPick = false
    on = true
  }

  fun end() {
    on = false
    awaitingPick = false
    wantPoint = false
    template = null
    mic.stop()
  }
}

@Composable
fun rememberHandsFree(): HandsFreeState {
  val mic = rememberVoiceMic()
  return remember(mic) { HandsFreeState(mic) }
}

/**
 * Wires the session to the capture flow. [formOpen] is true while a placed point's form is on screen: that form
 * listens then, and this only waits for it to close.
 */
@Composable
fun HandsFreeSession(state: HandsFreeState, captureVm: CaptureViewModel, formOpen: Boolean) {
  val context = LocalContext.current
  val ui by captureVm.state.collectAsStateWithLifecycle()
  val parser = remember { VoiceParser(VoiceVocabulary(emptyList())) }
  val paused = remember { booleanArrayOf(false) }

  val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
    if (granted) state.mic.start() else state.end()
  }

  // The layer was picked from the list the session asked for.
  LaunchedEffect(ui.template, ui.phase, state.awaitingPick) {
    val picked = ui.template
    if (state.awaitingPick && picked != null) {
      captureVm.cancel()
      // Voice drops points only; a line or area picked here ends the ask.
      if (picked.kind == GeometryKind.Point) state.begin(picked) else state.awaitingPick = false
    }
  }

  // Turning the session on starts the microphone, asking for it the first time.
  LaunchedEffect(state.on) {
    if (!state.on) return@LaunchedEffect
    paused[0] = false
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
      state.mic.start()
    } else {
      permission.launch(Manifest.permission.RECORD_AUDIO)
    }
  }

  fun dropPoint() {
    val t = state.template ?: return
    if (ui.busy) return
    captureVm.choose(t)
    captureVm.placeAtFix()
  }

  // No form is open: the only thing that matters is "point".
  DisposableEffect(state.on, formOpen, state.mic) {
    if (!state.on || formOpen) return@DisposableEffect onDispose {}
    state.mic.setHints(listOf("point", "new point", "pause", "resume"))
    val handler: (org.gratisgis.field.feature.forms.voice.Heard) -> Unit = { heard ->
      val commands = heard.alternatives.map { parser.parse(it) }.firstOrNull { list -> list.any { it !is VoiceCommand.Unrecognized } }.orEmpty()
      for (c in commands) {
        when {
          c == VoiceCommand.Resume -> {
            paused[0] = false
            state.mic.feedback.play(VoiceResult(emptyList(), Cue.RESUMED, null, "Listening"))
          }
          paused[0] -> Unit
          c == VoiceCommand.Pause -> {
            paused[0] = true
            state.mic.feedback.play(VoiceResult(emptyList(), Cue.PAUSED, null, "Paused. Say resume."))
          }
          c == VoiceCommand.NewPoint -> dropPoint()
          else -> Unit
        }
      }
    }
    state.mic.handler = handler
    onDispose { if (state.mic.handler === handler) state.mic.handler = null }
  }

  // "Point" said over an open form: once it has closed, the next point is dropped.
  LaunchedEffect(state.wantPoint, formOpen) {
    if (state.on && state.wantPoint && !formOpen) {
      delay(400)
      state.wantPoint = false
      dropPoint()
    }
  }

  // No GPS fix yet: say so, and the next "point" tries again.
  LaunchedEffect(ui.notice) {
    if (state.on && ui.notice == CaptureNotice.NoFix) {
      state.mic.feedback.play(VoiceResult(emptyList(), Cue.REJECTED, "no GPS fix yet, say point again", "No GPS fix yet"))
      state.mic.addLine("No GPS fix yet")
    }
  }
  // A fix looser than the collection asks for is kept and flagged, as the form's own "capture anyway" does.
  LaunchedEffect(ui.accuracyWarning) {
    if (state.on && ui.accuracyWarning != null) {
      state.mic.feedback.play(VoiceResult(emptyList(), Cue.ANSWER_CHECK, "weak GPS fix, kept and flagged", "Weak fix, flagged"))
      captureVm.captureAnyway()
    }
  }
  // A collection that asks to confirm a point at the fix is confirmed: there is no hand free to tap Save.
  LaunchedEffect(ui.confirming) {
    if (state.on && ui.confirming) captureVm.confirmSave()
  }
}

/** The strip on the map while a session is on: what to say, whether it is listening, and the way out. */
@Composable
fun HandsFreeBar(state: HandsFreeState, modifier: Modifier = Modifier) {
  if (!state.on) return
  Surface(
    color = MaterialTheme.colorScheme.secondaryContainer,
    contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
    shape = MaterialTheme.shapes.medium,
    modifier = modifier.fillMaxWidth().testTag("voice.points.bar"),
  ) {
    Row(
      Modifier.padding(horizontal = Spacing.s12, vertical = Spacing.s8),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
    ) {
      Column(Modifier.weight(1f)) {
        Text(stringResource(R.string.voice_points_on), style = MaterialTheme.typography.bodyMedium)
        val status = state.mic.status
        if (status != null) {
          Text(
            stringResource(
              when (status) {
                SpeechStatus.Listening -> FormsR.string.voice_status_listening
                SpeechStatus.Hearing -> FormsR.string.voice_status_hearing
                SpeechStatus.Working -> FormsR.string.voice_status_working
                SpeechStatus.Unavailable -> FormsR.string.voice_status_unavailable
                SpeechStatus.NoPermission -> FormsR.string.voice_status_no_permission
                SpeechStatus.NoLanguagePack -> FormsR.string.voice_status_no_language
                SpeechStatus.NeedsSignal -> FormsR.string.voice_status_needs_signal
              },
            ),
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.testTag("voice.points.status"),
          )
        }
        state.mic.lines.firstOrNull()?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
      }
      OutlinedButton(
        onClick = state::end,
        modifier = Modifier.heightIn(min = Spacing.touchTarget).testTag("voice.points.stop"),
      ) { Text(stringResource(R.string.voice_points_stop)) }
    }
  }
}
