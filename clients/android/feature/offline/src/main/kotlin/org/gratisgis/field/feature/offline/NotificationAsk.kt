// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import android.Manifest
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

/**
 * Returns a function that runs a download start after making sure the person has been asked for
 * the notification permission (Android 13 and up). The download keep-alive service shows its
 * "Downloading" notification only with it; without it the person sees nothing while the phone is
 * locked. The download starts whatever the answer.
 */
@Composable
fun rememberNotificationAsk(): (go: () -> Unit) -> Unit {
  val context = LocalContext.current
  var afterAsk by remember { mutableStateOf<(() -> Unit)?>(null) }
  val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
    afterAsk?.invoke()
    afterAsk = null
  }
  return { go ->
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) {
      afterAsk = go
      launcher.launch(Manifest.permission.POST_NOTIFICATIONS)
    } else {
      go()
    }
  }
}
