// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.voicespike

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

// THROWAWAY SPIKE. Holds the process and microphone permission while the phone is in a pocket with the screen off.
// The recognizer itself lives in the activity; this only keeps it alive and counts as "the app is in use".
class VoiceSpikeService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val nm = getSystemService(NotificationManager::class.java)
      if (nm.getNotificationChannel(CHANNEL) == null) {
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "Voice spike", NotificationManager.IMPORTANCE_LOW))
      }
    }
    val open = PendingIntent.getActivity(
      this, 0, Intent(this, VoiceSpikeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
      PendingIntent.FLAG_IMMUTABLE,
    )
    val n: Notification = NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(android.R.drawable.ic_btn_speak_now)
      .setContentTitle("Voice spike is listening")
      .setContentText("Tap to open")
      .setOngoing(true)
      .setContentIntent(open)
      .build()
    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
    } else {
      0
    }
    ServiceCompat.startForeground(this, 4210, n, type)
    return START_NOT_STICKY
  }

  private companion object {
    const val CHANNEL = "voice-spike"
  }
}
