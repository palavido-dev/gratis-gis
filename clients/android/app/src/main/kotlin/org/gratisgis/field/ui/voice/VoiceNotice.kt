// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.voice

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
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

/**
 * Returns a function that runs [go] (starting the microphone) after the person has been asked for the notification
 * permission, once. Listening starts whatever the answer.
 */
@Composable
fun rememberVoiceNoticeAsk(): (go: () -> Unit) -> Unit {
  val context = LocalContext.current
  var afterAsk by remember { mutableStateOf<(() -> Unit)?>(null) }
  val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
    val go = afterAsk
    afterAsk = null
    go?.invoke()
  }
  return { go ->
    if (voiceNoticeNeeded(context)) {
      context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(ASKED, true).apply()
      afterAsk = go
      launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
    } else {
      go()
    }
  }
}
