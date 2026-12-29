// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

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

/**
 * Starts and stops [StreamKeepAliveService]; streaming capture and walking a path or area call it from the visible app.
 * Each caller is an owner: the service runs while any owner holds it, so one stopping does not end it for the other.
 */
object StreamKeepAliveHost {
  private val owners = mutableSetOf<String>()

  fun start(context: Context, owner: String = "stream"): Boolean {
    if (!TrackLogHost.canStart(context)) return false
    synchronized(owners) { owners += owner }
    androidx.core.content.ContextCompat.startForegroundService(
      context,
      Intent(context, StreamKeepAliveService::class.java).setAction(StreamKeepAliveService.ACTION_START),
    )
    return true
  }

  fun stop(context: Context, owner: String = "stream") {
    val last = synchronized(owners) {
      owners -= owner
      owners.isEmpty()
    }
    if (last) context.stopService(Intent(context, StreamKeepAliveService::class.java))
  }
}

/**
 * A foreground service of type `location` that holds the location watch while a line or polygon
 * is being streamed, so the phone can be locked or the app backgrounded without the vertices
 * stopping. The vertices themselves are still collected by the capture screen's view model, which
 * lives as long as the process; this service is what keeps the process and the GPS alive.
 * It never restarts itself.
 */
class StreamKeepAliveService : Service() {
  private var held: AutoCloseable? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    ensureChannel()
    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0
    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(), type)
    if (held == null) held = TrackLogHost.environment?.location?.hold()
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    held?.close()
    held = null
    super.onDestroy()
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(NotificationManager::class.java)
    if (nm.getNotificationChannel(CHANNEL_ID) == null) {
      nm.createNotificationChannel(
        NotificationChannel(CHANNEL_ID, getString(R.string.stream_channel_name), NotificationManager.IMPORTANCE_LOW),
      )
    }
  }

  private fun notification(): Notification {
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_menu_mylocation)
      .setContentTitle(getString(R.string.stream_notification_title))
      .setContentText(getString(R.string.stream_notification_text))
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setContentIntent(open)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
  }

  companion object {
    const val ACTION_START = "org.gratisgis.field.device.gnss.STREAM_START"
    private const val CHANNEL_ID = "stream-capture"
    private const val NOTIFICATION_ID = 4108
  }
}
