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
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.core.location.LocationSource
import java.util.UUID

/** What the service needs from the app, set once at process start (the same seam the sync worker uses). */
interface TrackLogEnvironment {
  val location: LocationSource
  fun storeFor(): TrackStore

  /** False when nobody is signed in: a track needs a person to belong to, so none is recorded. */
  fun hasOwner(): Boolean = true

  /** Who a recording started now belongs to (their user id), so a later sign-in by someone else can end it. */
  fun ownerId(): String? = null
}

/** When a recording ends because of who is signed in. */
object TrackOwnership {
  /** A recording of [owner] ends when a different person [signedIn] arrives; the same person signing in again keeps it. */
  fun endsFor(owner: String?, signedIn: String?): Boolean = owner != null && owner != signedIn

  /** The clear of a removed account ends a recording of that account only. */
  fun endsForClear(owner: String?, clearedUser: String): Boolean = owner != null && owner == clearedUser
}

object TrackLogHost {
  @Volatile
  var environment: TrackLogEnvironment? = null

  private val _recording = MutableStateFlow<TrackProgress?>(null)

  /** Null when no track is being recorded. */
  val recording: StateFlow<TrackProgress?> get() = _recording

  internal fun publish(p: TrackProgress?) {
    _recording.value = p
    if (p == null) {
      recordingOwner = null
      closing = false
    }
  }

  /** Set the moment a recording is asked to end for who signs in, so no further fix is written while the service winds down. */
  @Volatile
  internal var closing: Boolean = false

  /** The user id of the person the recording in progress belongs to; null when none is running. */
  @Volatile
  var recordingOwner: String? = null
    internal set

  /**
   * Ends the recording in progress when it belongs to somebody other than [userId], and saves it under the person who
   * made it. A session that merely ended by itself does not call this: the recording goes on for the same person.
   */
  fun stopIfNotFor(context: Context, userId: String?) {
    if (_recording.value != null && TrackOwnership.endsFor(recordingOwner, userId)) {
      closing = true
      stop(context)
    }
  }

  /** Stop the recording and wait (up to [limitMs]) until its track is saved, e.g. before that person's tracks are deleted. */
  suspend fun stopAndWait(context: Context, limitMs: Long = 5_000) {
    if (_recording.value == null) return
    stop(context)
    kotlinx.coroutines.withTimeoutOrNull(limitMs) { _recording.first { it == null } }
  }

  private val _allowed = MutableStateFlow(true)

  /**
   * Whether the portal and the organization's device management allow track logging (see FieldPolicy). True by default,
   * which is how the app behaved before the setting existed. Turning it off stops new logging and a recording in
   * progress; tracks already recorded are kept until they are sent.
   */
  val allowed: StateFlow<Boolean> get() = _allowed

  fun setAllowed(context: Context, value: Boolean) {
    _allowed.value = value
    if (!value && _recording.value != null) stop(context)
  }

  /** True when the phone allows precise location, which a location foreground service needs. A receiver does not stand in for it. */
  fun canStart(context: Context): Boolean =
    context.checkSelfPermission(android.Manifest.permission.ACCESS_FINE_LOCATION) == android.content.pm.PackageManager.PERMISSION_GRANTED

  fun start(context: Context): Boolean {
    if (!_allowed.value || !canStart(context)) return false
    val i = Intent(context, TrackLogService::class.java).setAction(TrackLogService.ACTION_START)
    // Called from the visible app, which is what lets the service use location with the screen off.
    androidx.core.content.ContextCompat.startForegroundService(context, i)
    return true
  }

  fun stop(context: Context) {
    context.startService(Intent(context, TrackLogService::class.java).setAction(TrackLogService.ACTION_STOP))
  }
}

/**
 * Records a track as a foreground service of type `location`, so it
 * keeps going with the screen off. It is started by a person tapping
 * "Track log" in the visible app and shows a notification with a Stop
 * button for as long as it runs. It does not restart itself: if the
 * system kills it, the recording ends where it was.
 *
 * Untested on hardware and on a real device with the screen off: the
 * logic is tested on recorded fixes; the service itself has no automated
 * test yet.
 */
class TrackLogService : Service() {

  private var scope: CoroutineScope? = null
  private var session: TrackSession? = null
  private var held: AutoCloseable? = null
  private var collector: Job? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_STOP -> stopRecording()
      else -> startRecording()
    }
    return START_NOT_STICKY
  }

  private fun startRecording() {
    if (session != null) return
    val env = TrackLogHost.environment
    // The notification has to be up within seconds of startForegroundService, even when we then give up.
    ensureChannel()
    val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0
    ServiceCompat.startForeground(this, NOTIFICATION_ID, notification(TrackProgress()), type)
    if (env == null || !TrackLogHost.allowed.value || !env.hasOwner()) {
      stopSelf()
      return
    }
    val s = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    scope = s
    val track = TrackSession(UUID.randomUUID().toString(), env.storeFor(), namePrefix = getString(R.string.track_default_name))
    session = track
    val location = env.location
    held = location.hold()
    TrackLogHost.closing = false
    TrackLogHost.publish(TrackProgress())
    TrackLogHost.recordingOwner = env.ownerId()
    collector = s.launch {
      track.start(System.currentTimeMillis())
      var lastSeen = Long.MIN_VALUE
      location.state.collect { st ->
        val fix = st.fix ?: return@collect
        if (fix.elapsedMs == lastSeen) return@collect
        lastSeen = fix.elapsedMs
        if (GpsBanners.isStale(fix, location.nowElapsedMs())) return@collect
        if (TrackLogHost.closing) return@collect
        // A point can arrive after the account's tracks were cleared (the clear gave up waiting): its track is gone, so drop it.
        val saved = try {
          track.onFix(fix, external = st.receiver != null)
        } catch (e: kotlinx.coroutines.CancellationException) {
          throw e
        } catch (e: Exception) {
          false
        }
        if (saved) {
          TrackLogHost.publish(track.progress)
          notify(track.progress)
        }
      }
    }
  }

  private fun stopRecording() {
    val track = session
    collector?.cancel()
    collector = null
    held?.close()
    held = null
    if (track != null) {
      // The service is going away; finish the row before it does.
      runBlocking { track.finish(System.currentTimeMillis()) }
    }
    session = null
    scope?.cancel()
    scope = null
    TrackLogHost.publish(null)
    ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    stopSelf()
  }

  override fun onDestroy() {
    // A kill or a plain stopSelf: save what there is.
    if (session != null) stopRecording()
    super.onDestroy()
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = getSystemService(NotificationManager::class.java)
    if (nm.getNotificationChannel(CHANNEL_ID) == null) {
      nm.createNotificationChannel(
        NotificationChannel(CHANNEL_ID, getString(R.string.track_channel_name), NotificationManager.IMPORTANCE_LOW),
      )
    }
  }

  private fun notify(p: TrackProgress) {
    getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification(p))
  }

  private fun notification(p: TrackProgress): Notification {
    val stop = PendingIntent.getService(
      this, 0, Intent(this, TrackLogService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE,
    )
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
    }
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.ic_menu_mylocation)
      .setContentTitle(getString(R.string.track_notification_title))
      .setContentText(getString(R.string.track_notification_text, p.pointCount, formatDistance(p.distanceM)))
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setContentIntent(open)
      .addAction(0, getString(R.string.track_notification_stop), stop)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .build()
  }

  companion object {
    const val ACTION_START = "org.gratisgis.field.device.gnss.TRACK_START"
    const val ACTION_STOP = "org.gratisgis.field.device.gnss.TRACK_STOP"
    private const val CHANNEL_ID = "track-log"
    private const val NOTIFICATION_ID = 4107
  }
}

/** 850 m, 1.2 km: what the notification and the screen say. */
fun formatDistance(metres: Double): String =
  if (metres < 1000) "%d m".format(metres.toInt()) else "%.1f km".format(metres / 1000)
