// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.voice

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Button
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
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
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
import org.gratisgis.field.feature.forms.voice.VoiceKeepAliveHost
import org.gratisgis.field.feature.forms.voice.VoiceMic
import org.gratisgis.field.feature.forms.voice.isProblem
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
/** How long an average of fixes may go on in a session before it is taken as it stands. */
private const val AVERAGE_PATIENCE_MS = 20_000L

/** A "point" over a form is dropped within this long of the form closing, or not at all. */
private const val NEXT_POINT_MAX_AGE_MS = 5_000L

/** Why a hands-free session could not start or had to stop. Each is said to the person in words, with what to do. */
enum class VoiceProblem(val message: Int) {
  NoPermission(R.string.voice_problem_no_permission),
  Unavailable(R.string.voice_problem_unavailable),
  NoLanguagePack(R.string.voice_problem_no_language),
  NeedsSignal(R.string.voice_problem_needs_signal),
  NoPointLayer(R.string.voice_problem_no_point_layer),
  ;

  /** The fix is in the phone's Settings for the app. */
  val opensSettings: Boolean get() = this == NoPermission

  companion object {
    /** How a stopped microphone is told to the person; null for a status that is not a stop. */
    fun from(status: SpeechStatus?): VoiceProblem? = when (status) {
      SpeechStatus.NoPermission -> NoPermission
      SpeechStatus.Unavailable -> Unavailable
      SpeechStatus.NoLanguagePack -> NoLanguagePack
      SpeechStatus.NeedsSignal -> NeedsSignal
      else -> null
    }
  }
}

@Stable
class HandsFreeState(val mic: VoiceMic) {
  var on by mutableStateOf(false)
    private set

  /** The point layer (or class) each "point" adds to. */
  var template by mutableStateOf<CaptureTemplate?>(null)
    private set

  /** Set by a form that was told "point": the next point is dropped once that form has closed. */
  var wantPoint by mutableStateOf(false)
    private set
  private var wantPointAt = 0L

  /** Whether the app is on screen. Points are only dropped then. */
  val visible: Boolean get() = mic.appVisible

  /**
   * A form was told "point" and has saved. With the app on screen the next point is dropped once the form closes.
   * Off screen it is refused, not postponed: a point dropped later, when the screen comes back, would be at a spot
   * the person has walked on from, carrying values from the one before.
   */
  fun requestNext() {
    if (!on) return
    if (!visible) {
      refuseNext("saved, open the app for the next point")
      return
    }
    wantPoint = true
    wantPointAt = android.os.SystemClock.elapsedRealtime()
  }

  /** The request is spent; true when it is still fresh enough to act on. */
  fun takeNext(): Boolean {
    val fresh = wantPoint && android.os.SystemClock.elapsedRealtime() - wantPointAt <= NEXT_POINT_MAX_AGE_MS
    wantPoint = false
    // An old request is dropped with the words that came with it, so they cannot land on a later point.
    if (!fresh) mic.carry = null
    return fresh
  }

  fun refuseNext(spoken: String) {
    wantPoint = false
    mic.carry = null
    mic.feedback.play(VoiceResult(emptyList(), Cue.REJECTED, spoken, spoken))
    mic.addLine(spoken)
  }

  /** The session was asked for on a collection with several layers: the next layer picked is the session's. */
  var awaitingPick by mutableStateOf(false)

  /** Set when the session could not start or had to stop; the dialog shows it and clears it. */
  var problem by mutableStateOf<VoiceProblem?>(null)

  /** The session was on and stopped by itself, as against one that never started: the title says "stopped". */
  var problemIsStop by mutableStateOf(false)

  /** The microphone reported a status. One that means it cannot listen ends the session and says why. */
  fun micStopped(status: SpeechStatus?) {
    val why = VoiceProblem.from(status) ?: return
    if (!on) return
    val seen = visible
    end()
    problemIsStop = true
    problem = why
    // With the screen off nobody can read it: say it aloud, if the phone still lets the app speak.
    if (!seen) {
      mic.feedback.play(VoiceResult(emptyList(), Cue.REJECTED, "voice points stopped, open the app", "Voice stopped"))
    }
  }

  /** The keep-alive service is running: listening carries on with the app off screen. Points still wait for the screen. */
  var keptAlive by mutableStateOf(false)

  /** A point the session itself dropped is on its way to its form; the weak-fix and confirm steps are answered for it only. */
  var dropping by mutableStateOf(false)

  /** The capture has placed a point and is handing it to its form: what was said after "point" is now that form's. */
  fun pointHandedToForm() = mic.carried.handedToForm(byVoice = on && dropping)

  fun begin(chosen: CaptureTemplate) {
    template = chosen
    awaitingPick = false
    mic.paused = false
    mic.carry = null
    mic.resetSavedPoints()
    on = true
  }

  fun end() {
    on = false
    awaitingPick = false
    wantPoint = false
    dropping = false
    keptAlive = false
    mic.carry = null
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

  // The microphone is allowed first: Android refuses a microphone service for an app without it.
  // The notification the microphone service shows needs its own permission (Android 13 and up): asked once,
  // here, and listening starts whatever the answer.
  val askNotice = rememberVoiceNoticeAsk()
  fun startListening() {
    askNotice { startWhenStillOn({ state.on }) { state.mic.start() } }
  }
  // The service runs while the session is listening: it goes when listening stops by itself (no signal, no
  // speech pack, no permission) and comes back when it restarts.
  LaunchedEffect(state.on, state.mic.active) {
    if (!state.on) return@LaunchedEffect
    if (!state.mic.active && state.keptAlive) {
      VoiceKeepAliveHost.stop(context)
      state.keptAlive = false
    } else if (state.mic.active && !state.keptAlive && state.visible) {
      state.keptAlive = VoiceKeepAliveHost.start(context)
    }
  }
  val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
    if (granted) {
      startListening()
    } else {
      state.end()
      state.problemIsStop = false
      state.problem = VoiceProblem.NoPermission
    }
  }
  // The microphone could not be used (no recognizer, no language pack, permission taken away): end, and say why.
  LaunchedEffect(state.mic.status) { state.micStopped(state.mic.status) }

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
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
      startListening()
    } else {
      permission.launch(Manifest.permission.RECORD_AUDIO)
    }
  }

  // While a session is on the screen stays on, and the service goes when the session does.
  val view = androidx.compose.ui.platform.LocalView.current
  DisposableEffect(state.on) {
    val wasOn = state.on
    if (wasOn) view.keepScreenOn = true
    onDispose {
      view.keepScreenOn = false
      if (wasOn) VoiceKeepAliveHost.stop(context)
    }
  }

  fun dropPoint() {
    val t = state.template ?: return
    // A point cannot be taken now: it is refused out loud, never dropped or doubled in silence.
    pointRefusal(visible = state.visible, busy = ui.busy, dropping = state.dropping)?.let { (spoken, line) ->
      state.mic.carry = null
      state.mic.feedback.play(VoiceResult(emptyList(), Cue.REJECTED, spoken, line))
      return
    }
    state.dropping = true
    captureVm.choose(t)
    captureVm.placeAtFix()
    // Judged here, from the outcome of this very call, so every "point" with no fix is answered and not only the first.
    if (captureVm.state.value.notice == CaptureNotice.NoFix) {
      state.dropping = false
      state.mic.carry = null
      state.mic.feedback.play(VoiceResult(emptyList(), Cue.REJECTED, "no GPS fix yet, say it again", "No GPS fix yet"))
      state.mic.addLine("No GPS fix yet")
    }
  }

  // No form is open: the only thing that matters is "point".
  DisposableEffect(state.on, formOpen, state.mic) {
    if (!state.on || formOpen) return@DisposableEffect onDispose {}
    state.mic.setHints(listOf("point", "new point", "pause", "resume"))
    val handler: (org.gratisgis.field.feature.forms.voice.Heard) -> Unit = { heard ->
      val split = heard.alternatives.map { parser.parseSplit(it, stopAtPoint = true) }
        .firstOrNull { sp -> sp.commands.any { it !is VoiceCommand.Unrecognized } }
      // Not a command: shown for a moment so the person sees what the phone heard (a misheard "point"), never kept.
      if (split == null) state.mic.showNotCommand(heard.alternatives.firstOrNull())
      for (c in split?.commands.orEmpty()) {
        when {
          c == VoiceCommand.Resume -> {
            state.mic.paused = false
            state.mic.feedback.play(VoiceResult(emptyList(), Cue.RESUMED, null, "Listening"))
          }
          state.mic.paused -> Unit
          c == VoiceCommand.Pause -> {
            state.mic.paused = true
            state.mic.feedback.play(VoiceResult(emptyList(), Cue.PAUSED, null, "Paused. Say resume."))
          }
          c == VoiceCommand.NewPoint -> {
            // What was said after "point" ("point, cover forty") is for the new form, which takes it once it is up.
            state.mic.carry = split?.tail
            dropPoint()
          }
          else -> Unit
        }
      }
    }
    state.mic.handler = handler
    onDispose { if (state.mic.handler === handler) state.mic.handler = null }
  }

  // With the keep-alive service the microphone stays open when the app leaves the screen. Without it (the phone
  // would not start one) listening pauses with the screen and carries on when it is back.
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  DisposableEffect(lifecycle, state.on) {
    var pausedForScreen = false
    val observer = LifecycleEventObserver { _, event ->
      when (event) {
        Lifecycle.Event.ON_STOP -> {
          state.mic.appVisible = false
          if (state.on && !state.keptAlive) {
            pausedForScreen = state.mic.active
            state.mic.stop()
          }
        }
        Lifecycle.Event.ON_START -> {
          state.mic.appVisible = true
          if (state.on && pausedForScreen) {
            pausedForScreen = false
            state.mic.start()
          }
        }
        else -> Unit
      }
    }
    lifecycle.addObserver(observer)
    onDispose { lifecycle.removeObserver(observer) }
  }

  // "Point" said over an open form: once it has closed, the next point is dropped.
  LaunchedEffect(state.wantPoint, formOpen) {
    if (state.on && state.wantPoint && !formOpen) {
      delay(400)
      if (!state.takeNext()) return@LaunchedEffect
      if (state.visible) dropPoint() else state.refuseNext("saved, open the app for the next point")
    }
  }

  // A fix looser than the collection asks for is kept and flagged, as the form's own "capture anyway" does.
  LaunchedEffect(ui.accuracyWarning) {
    if (state.on && state.dropping && ui.accuracyWarning != null) {
      state.mic.feedback.play(VoiceResult(emptyList(), Cue.ANSWER_CHECK, "weak GPS fix, kept and flagged", "Weak fix, flagged"))
      captureVm.captureAnyway()
    }
  }
  // A collection that asks to confirm a point at the fix is confirmed: there is no hand free to tap Save. It is said.
  LaunchedEffect(ui.confirming) {
    if (state.on && state.dropping && ui.confirming) {
      state.mic.feedback.play(VoiceResult(emptyList(), Cue.NONE, "kept at your location", "Kept at your location"))
      captureVm.confirmSave()
    }
  }
  // Averaging collects fixes before it places the point. Say so, and take what there is after a while, so a
  // run of loose fixes does not leave the session silent.
  LaunchedEffect(ui.averaging != null) {
    if (state.on && state.dropping && ui.averaging != null) {
      state.mic.feedback.play(VoiceResult(emptyList(), Cue.NONE, "averaging your position", "Averaging"))
      delay(AVERAGE_PATIENCE_MS)
      if (captureVm.state.value.averaging != null) {
        state.mic.feedback.play(VoiceResult(emptyList(), Cue.NONE, "taking the average so far", "Taking the average so far"))
        captureVm.acceptAverage()
      }
    }
  }
  // The engine refused the spot: the point was not placed, so nothing is on its way to a form.
  LaunchedEffect(ui.problems) {
    if (state.on && state.dropping && ui.problems.isNotEmpty()) {
      state.dropping = false
      state.mic.carry = null
      state.mic.feedback.play(VoiceResult(emptyList(), Cue.REJECTED, "that spot was refused, say it again", "Spot refused"))
    }
  }
  // Its form is up: the point has been handed on.
  LaunchedEffect(formOpen) {
    if (formOpen) state.dropping = false else state.mic.carried.formClosed()
  }
  // The point never reached a form: the person cancelled it, or the layer had nothing to open. Judged from the capture's own
  // state, so no path has to remember to clear it. A short wait lets a form that is just being handed the point appear first.
  LaunchedEffect(ui.phase, ui.busy, ui.averaging != null, formOpen, state.dropping) {
    if (!state.dropping) return@LaunchedEffect
    if (!pointIsOver(ui.phase == org.gratisgis.field.feature.capture.CapturePhase.Idle, ui.busy, ui.averaging != null, formOpen)) return@LaunchedEffect
    kotlinx.coroutines.delay(600)
    state.dropping = false
    state.mic.carry = null
  }
  // The layer picker was closed without a choice: the ask is over, so a layer picked later by hand starts nothing.
  LaunchedEffect(ui.phase) {
    if (state.awaitingPick && ui.phase == org.gratisgis.field.feature.capture.CapturePhase.Idle) state.awaitingPick = false
  }
}

/**
 * The strip on the map while a session is on: one status (a dot and the words), what is being said as it is said,
 * the last result, and the way out. Hidden while a point's form is up, because the form has the same strip.
 */
@Composable
fun HandsFreeBar(state: HandsFreeState, hidden: Boolean = false, modifier: Modifier = Modifier) {
  if (!state.on || hidden) return
  val status = state.mic.status
  val dot = if (status == SpeechStatus.Hearing) MaterialTheme.colorScheme.tertiary else MaterialTheme.colorScheme.primary
  Column(modifier, verticalArrangement = Arrangement.spacedBy(Spacing.s4)) {
  Surface(
    color = MaterialTheme.colorScheme.secondaryContainer,
    contentColor = MaterialTheme.colorScheme.onSecondaryContainer,
    shape = MaterialTheme.shapes.medium,
    modifier = Modifier.fillMaxWidth().testTag("voice.points.bar"),
  ) {
    Column(Modifier.padding(horizontal = Spacing.s12, vertical = Spacing.s8), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        if (status != null) Box(Modifier.size(12.dp).background(dot, CircleShape))
        Text(
          if (status != null) {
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
            )
          } else {
            ""
          },
          style = MaterialTheme.typography.titleSmall,
          modifier = Modifier
            .weight(1f)
            .testTag("voice.points.status")
            // Only a problem that ends listening is announced by itself; "Listening" and "Hearing you" change on every
            // phrase, and a screen reader speaking them would be heard by the microphone.
            .semantics { if (status?.isProblem() == true) liveRegion = LiveRegionMode.Polite },
        )
        // A filled button, so it reads as pressable in bright sun and never looks disabled.
        Button(
          onClick = state::end,
          modifier = Modifier.heightIn(min = Spacing.touchTarget).testTag("voice.points.stop"),
        ) { Text(stringResource(R.string.voice_points_stop)) }
      }
      // What is being said right now, or a phrase that was not a command: on screen only, and gone in moments.
      val partial = state.mic.partial
      val notCommand = state.mic.notCommand
      val last = state.mic.lines.firstOrNull()
      Surface(
        color = MaterialTheme.colorScheme.surface,
        contentColor = MaterialTheme.colorScheme.onSurface,
        shape = MaterialTheme.shapes.small,
        modifier = Modifier.fillMaxWidth(),
      ) {
        Column(Modifier.padding(horizontal = Spacing.s12, vertical = Spacing.s8)) {
          if (partial != null || notCommand != null) {
            Text(
              stringResource(if (partial != null) FormsR.string.voice_you_said else FormsR.string.voice_not_command),
              style = MaterialTheme.typography.labelSmall,
            )
            Text("\u201C${partial ?: notCommand}\u201D", style = MaterialTheme.typography.bodyLarge, modifier = Modifier.testTag("voice.points.heard"))
            if (partial == null) Text(stringResource(R.string.voice_say_point_again), style = MaterialTheme.typography.bodySmall)
          } else if (last != null) {
            Text(last, style = MaterialTheme.typography.bodyMedium)
          } else {
            Text(stringResource(R.string.voice_points_on), style = MaterialTheme.typography.bodyMedium)
          }
        }
      }
    }
  }
  // After a save: which point of this session it was, whether it was saved by voice or by the button.
  state.mic.savedNotice?.let { n ->
    Surface(
      color = MaterialTheme.colorScheme.tertiaryContainer,
      contentColor = MaterialTheme.colorScheme.onTertiaryContainer,
      shape = MaterialTheme.shapes.medium,
      modifier = Modifier.fillMaxWidth().testTag("voice.points.saved"),
    ) {
      Text(
        stringResource(R.string.voice_saved_point, n),
        style = MaterialTheme.typography.titleSmall,
        modifier = Modifier.padding(horizontal = Spacing.s12, vertical = Spacing.s8),
      )
    }
  }
  }
}

/** Says why a session did not start, in words, with the way to Settings when that is the fix. */
@Composable
fun HandsFreeProblemDialog(state: HandsFreeState) {
  val why = state.problem ?: return
  val context = LocalContext.current
  androidx.compose.material3.AlertDialog(
    onDismissRequest = { state.problem = null },
    title = { Text(stringResource(if (state.problemIsStop) R.string.voice_problem_stopped_title else R.string.voice_problem_title)) },
    text = { Text(stringResource(why.message), modifier = Modifier.testTag("voice.problem.message")) },
    confirmButton = {
      if (why.opensSettings) {
        androidx.compose.material3.TextButton(onClick = {
          state.problem = null
          context.startActivity(
            android.content.Intent(
              android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
              android.net.Uri.fromParts("package", context.packageName, null),
            ).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK),
          )
        }) { Text(stringResource(org.gratisgis.field.feature.capture.R.string.capture_settings_open)) }
      }
    },
    dismissButton = {
      androidx.compose.material3.TextButton(onClick = { state.problem = null }, modifier = Modifier.testTag("voice.problem.close")) {
        Text(stringResource(R.string.voice_problem_close))
      }
    },
  )
}

/**
 * What a spoken "point" is answered with when it cannot be taken now, as (spoken, shown), or null when it can. A point
 * said while the last one is still being placed or its form is still opening would replace it or place a second one;
 * it is refused out loud instead. The iPhone says the same words.
 */
internal fun pointRefusal(visible: Boolean, busy: Boolean, dropping: Boolean): Pair<String, String>? = when {
  !visible -> "the screen is off, open the app, then say it again" to "Screen is off"
  busy -> "one moment, then say it again" to "Busy, say it again"
  dropping -> "the last point is not finished, say it again" to "Last point not finished"
  else -> null
}

/**
 * Whether a point that was started is over without a form: the capture is idle (nothing placing, averaging or being
 * checked) and no form is up. A form that is on its way keeps the capture busy or already open, so it never counts.
 */
internal fun pointIsOver(captureIdle: Boolean, busy: Boolean, averaging: Boolean, formOpen: Boolean): Boolean =
  captureIdle && !busy && !averaging && !formOpen
