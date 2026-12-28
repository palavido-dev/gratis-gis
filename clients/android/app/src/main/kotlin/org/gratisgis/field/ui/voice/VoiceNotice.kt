// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.voice

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext

private const val PREFS = "voice_notice"
private const val ASKED = "asked"

/**
 * Whether the notification permission still has to be asked for before hands-free voice starts: Android 13 and up,
 * not allowed, and not asked before. The microphone service shows its "Listening" notification only with the
 * permission. After a no the person is not asked again each time.
 */
internal fun voiceNoticeNeeded(context: Context): Boolean =
  Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
    context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
    !context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(ASKED, false)

/** True after an explicit no: Android keeps this false before the first question and after a dismissal. */
private fun explicitNo(context: Context): Boolean {
  var c = context
  while (c is android.content.ContextWrapper) {
    if (c is android.app.Activity) {
      return androidx.core.app.ActivityCompat.shouldShowRequestPermissionRationale(c, Manifest.permission.POST_NOTIFICATIONS)
    }
    c = c.baseContext
  }
  return false
}

/**
 * The ask itself, with the phone's answers behind functions so a test can stand in for them: [needed] says whether
 * the question is still due, [markAsked] remembers it was put, [launch] shows the system question. What was waiting
 * runs once the answer comes, whatever it is.
 */
internal class VoiceNoticeAsk(
  private val needed: () -> Boolean,
  private val markAsked: () -> Unit,
  private val launch: () -> Unit,
) {
  private var waiting: (() -> Unit)? = null
  private var open = false

  /** While the question is open a second ask only replaces what waits: one question, one start. */
  fun ask(go: () -> Unit) {
    if (open) {
      waiting = go
    } else if (needed()) {
      open = true
      waiting = go
      launch()
    } else {
      go()
    }
  }

  /**
   * The answer came. [granted] is a yes; [explicitNo] is true only after the person said no (Android reports a
   * dismissed question as not granted too). Only a yes or an explicit no counts as asked.
   */
  fun answered(granted: Boolean, explicitNo: () -> Boolean) {
    if (!granted && explicitNo()) markAsked()
    open = false
    val go = waiting
    waiting = null
    go?.invoke()
  }
}

/** Starts the microphone only if the session is still on once the answer came (it can take a while). */
internal fun startWhenStillOn(on: () -> Boolean, start: () -> Unit) {
  if (on()) start()
}

/**
 * Returns a function that runs [go] (starting the microphone) after the person has been asked for the notification
 * permission, once. Listening starts whatever the answer.
 */
@Composable
fun rememberVoiceNoticeAsk(): (go: () -> Unit) -> Unit {
  val context = LocalContext.current
  val gate = remember { arrayOfNulls<VoiceNoticeAsk>(1) }
  val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted -> gate[0]?.answered(granted) { explicitNo(context) } }
  val ask = remember {
    VoiceNoticeAsk(
      needed = { voiceNoticeNeeded(context) },
      markAsked = { context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(ASKED, true).apply() },
      launch = { launcher.launch(Manifest.permission.POST_NOTIFICATIONS) },
    ).also { gate[0] = it }
  }
  return { go -> ask.ask(go) }
}
