// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.feature.sync.DownloadFailure
import org.gratisgis.field.feature.sync.DownloadProgress
import org.gratisgis.field.feature.sync.OfflineDownloader
import java.io.File

/**
 * What the offline areas and account screens need from the app. The
 * application implements it (it owns the database, the signed-in
 * account, the portal client and the engine); the screens never reach
 * for those themselves.
 */
interface OfflineEnvironment {
  val db: FieldDatabase

  /** Downloads started from the screens, which outlive the screen. */
  val jobs: OfflineJobs

  /** Whether the device has a network right now. */
  val online: StateFlow<Boolean>

  /** The signed-in account on the connected portal, or null. */
  fun accountScope(): AccountScope?

  /** The connected portal's client, or null when none is known. */
  fun portal(): PortalClient?

  /** A downloader for the signed-in account, or null when signed out or the engine did not load. */
  suspend fun downloader(): OfflineDownloader?

  /** Who is signed in, for the account screen. */
  fun signedInName(): String?

  /** The portal's host name, for the account screen. */
  fun portalHost(): String?

  /** What a support person needs to know about this install and device; see [Diagnostics]. */
  suspend fun diagnosticsInfo(): DiagnosticsInfo

  /** The app's own recent log lines, newest last, for the diagnostics file. */
  suspend fun recentLog(maxLines: Int): List<String>

  /** The folders of captured photos and of offline map files, for the leftover-files count. Null: not counted. */
  val photoFolder: File? get() = null
  val packageFolder: File? get() = null

  /** Where the diagnostics file is written (app cache, no permission needed). */
  val diagnosticsDir: File

  /** Hand a finished diagnostics file to the share sheet. */
  fun shareDiagnostics(file: File)
}

/** One download the screens started: the whole collection, or a single area. */
data class OfflineJob(
  val kind: Kind,
  /** For [Kind.Area], the area being fetched. */
  val areaId: String? = null,
  val running: Boolean = true,
  val progress: DownloadProgress? = null,
  /** Why the job stopped, when it did not finish. */
  val error: String? = null,
  /** Set when the failure has a code the screen can translate (see [DownloadFailure]). */
  val failure: DownloadFailure? = null,
  /**
   * Which start this is. A job that finishes between two frames is seen
   * only as finished, so a screen keys its reload on this as well as on
   * [running]; otherwise a quick download would never be re-read.
   */
  val serial: Long = 0,
) {
  enum class Kind { Collection, Area }

  /**
   * The serial of this job when it ended well, else null. A screen that re-reads what is on the phone keys on
   * this alone: a start, a failure, a cancel or a dismissed card must not trigger the re-read.
   */
  fun finishedSerial(): Long? = if (!running && error == null) serial else null
}

/**
 * The downloads in flight, one per collection. Held by the application,
 * so a download started on the offline areas screen carries on when the
 * person leaves it, and the screen shows it again when they come back.
 * A second request for a collection that is already downloading is
 * ignored.
 */
class OfflineJobs(private val scope: CoroutineScope) {
  private val _jobs = MutableStateFlow<Map<String, OfflineJob>>(emptyMap())
  private val serials = java.util.concurrent.atomic.AtomicLong()

  /** The latest job per collection id; a finished one stays until [dismiss]. */
  val jobs: StateFlow<Map<String, OfflineJob>> get() = _jobs

  /** True when the job was started, false when the collection already had one running. */
  fun start(
    collectionId: String,
    kind: OfflineJob.Kind,
    areaId: String? = null,
    run: suspend (onProgress: (DownloadProgress) -> Unit) -> Unit,
  ): Boolean {
    synchronized(this) {
      if (_jobs.value[collectionId]?.running == true) return false
      _jobs.value = _jobs.value + (collectionId to OfflineJob(kind, areaId, serial = serials.incrementAndGet()))
    }
    scope.launch {
      try {
        run { p -> _jobs.update { all -> all[collectionId]?.let { all + (collectionId to it.copy(progress = p)) } ?: all } }
        _jobs.update { all -> all[collectionId]?.let { all + (collectionId to it.copy(running = false)) } ?: all }
      } catch (e: CancellationException) {
        _jobs.update { all -> all - collectionId }
        throw e
      } catch (t: Throwable) {
        _jobs.update { all ->
          all[collectionId]?.let { all + (collectionId to it.copy(running = false, error = t.message ?: t.toString(), failure = t as? DownloadFailure)) } ?: all
        }
      }
    }
    return true
  }

  /** Forget a finished job (the message about it has been read). */
  fun dismiss(collectionId: String) {
    _jobs.update { all -> if (all[collectionId]?.running == true) all else all - collectionId }
  }
}
