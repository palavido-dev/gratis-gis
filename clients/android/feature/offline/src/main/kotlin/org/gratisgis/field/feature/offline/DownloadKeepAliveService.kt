// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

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
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/**
 * Where the service finds the downloads in flight. The application sets it in `onCreate`;
 * a service started by the system cannot reach a view model.
 */
object DownloadKeepAliveHost {
  @Volatile
  var jobs: OfflineJobs? = null

  /** Called from the visible app when a download starts: keeps the process alive while the phone is locked or the app is left. */
  fun start(context: Context) {
    androidx.core.content.ContextCompat.startForegroundService(
      context,
      Intent(context, DownloadKeepAliveService::class.java).setAction(DownloadKeepAliveService.ACTION_START),
    )
  }
}

/**
 * A foreground service of type `dataSync` that runs for as long as a download started on the
 * Download this area sheet (or the offline areas screen) is running, so leaving the app or
 * locking the phone does not let the system end it half way. The download itself still runs in
 * the application's own scope, where the screens read its progress; this service only raises
 * the process's priority and says so in a notification. It stops itself when no job is
 * running, and never restarts itself.
 */
class DownloadKeepAliveService : Service() {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private var watch: Job? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    ensureChannel()
    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC else 0
    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(), type)
    val jobs = DownloadKeepAliveHost.jobs
    if (jobs == null) {
      stopSelf()
      return START_NOT_STICKY
    }
    if (watch == null) {
      watch = scope.launch {
        // Wait until nothing is running. The job was started just before this service, but give
        // the flow a moment to show it so a quick start is not mistaken for no download.
        kotlinx.coroutines.delay(1_500)
        jobs.jobs.first { all -> all.values.none { it.running } }
        stopSelf()
      }
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    scope.cancel()
    super.onDestroy()
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(NotificationManager::class.java)
    if (nm.getNotificationChannel(CHANNEL_ID) == null) {
      nm.createNotificationChannel(
        NotificationChannel(CHANNEL_ID, getString(R.string.dl_channel_name), NotificationManager.IMPORTANCE_LOW),
      )
    }
  }

  private fun notification(): Notification {
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.stat_sys_download)
      .setContentTitle(getString(R.string.dl_notification_title))
      .setContentText(getString(R.string.dl_notification_text))
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setContentIntent(open)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
  }

  companion object {
    const val ACTION_START = "org.gratisgis.field.feature.offline.DOWNLOAD_START"
    private const val CHANNEL_ID = "offline-download"
    private const val NOTIFICATION_ID = 4109
  }
}
