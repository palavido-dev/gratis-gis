// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import org.gratisgis.field.feature.forms.R

/** Starts and stops [VoiceKeepAliveService]; the hands-free session calls it from the visible app, after the microphone is allowed. */
object VoiceKeepAliveHost {
  /** False when the phone would not start it: listening then stops with the screen, as it did before. */
  fun start(context: Context): Boolean = try {
    androidx.core.content.ContextCompat.startForegroundService(context, Intent(context, VoiceKeepAliveService::class.java))
    true
  } catch (e: Exception) {
    false
  }

  fun stop(context: Context) {
    context.stopService(Intent(context, VoiceKeepAliveService::class.java))
  }
}

/**
 * A foreground service of type `microphone` that keeps the app's process, and so its listening, alive while a
 * hands-free session is on and the app is not on screen (the phone locked, or another app in front). Android takes
 * the microphone from an app with no such service. It listens for nothing itself: the session's recognizer lives
 * in the app. It never restarts itself.
 */
class VoiceKeepAliveService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    ensureChannel()
    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(), type)
    return START_NOT_STICKY
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(NotificationManager::class.java)
    if (nm.getNotificationChannel(CHANNEL_ID) == null) {
      nm.createNotificationChannel(NotificationChannel(CHANNEL_ID, getString(R.string.voice_channel_name), NotificationManager.IMPORTANCE_LOW))
    }
  }

  private fun notification(): Notification {
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentTitle(getString(R.string.voice_notification_title))
      .setContentText(getString(R.string.voice_notification_text))
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setContentIntent(open)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
  }

  private companion object {
    const val CHANNEL_ID = "voice-session"
    const val NOTIFICATION_ID = 4109
  }
}
