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
    // Never the reason a download does not start: the system refuses once the day's allowance
    // for a data sync service is used up, and the download then simply runs as it did before.
    try {
      androidx.core.content.ContextCompat.startForegroundService(
        context,
        Intent(context, DownloadKeepAliveService::class.java).setAction(DownloadKeepAliveService.ACTION_START),
      )
    } catch (e: RuntimeException) {
      android.util.Log.w("DownloadKeepAlive", "Could not start the download service; the download runs without the raised priority", e)
    }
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
    try {
      ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(), type)
    } catch (e: RuntimeException) {
      android.util.Log.w("DownloadKeepAlive", "startForeground refused", e)
      stopSelf()
      return START_NOT_STICKY
    }
    val jobs = DownloadKeepAliveHost.jobs
    if (jobs == null) {
      stopSelf()
      return START_NOT_STICKY
    }
    // One watcher for the latest start: a second download started while the first is finishing
    // must not be stopped by the first's end.
    watch?.cancel()
    watch = scope.launch {
      // Wait until nothing is running. The job was started just before this service, but give
      // the flow a moment to show it so a quick start is not mistaken for no download.
      kotlinx.coroutines.delay(1_500)
      jobs.jobs.first { all -> all.values.none { it.running } }
      stopSelf(startId)
    }
    return START_NOT_STICKY
  }

  /**
   * Android 15 allows a data sync service about six hours in a day. When that runs out the system
   * calls this, and the service must stop at once or the app is killed. The download carries on
   * in the app's own scope; it just no longer has the raised priority.
   */
  override fun onTimeout(startId: Int, fgsType: Int) {
    stopSelf()
  }

  override fun onTimeout(startId: Int) {
    stopSelf()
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
        NotificationChannel(CHANNEL_ID, getString(R.string.dl_channel_name), NotificationManager.IMPORTANCE_DEFAULT)
          .apply {
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            // Default importance so the lock screen shows it, but no sound or buzz.
            setSound(null, null)
            enableVibration(false)
          },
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
      .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
      .setContentIntent(open)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
  }

  companion object {
    const val ACTION_START = "org.gratisgis.field.feature.offline.DOWNLOAD_START"
    private const val CHANNEL_ID = "offline-download-v2" // v2: a channel's importance cannot be raised once created
    private const val NOTIFICATION_ID = 4109
  }
}
