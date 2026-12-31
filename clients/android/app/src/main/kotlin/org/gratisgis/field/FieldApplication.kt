// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.app.Application
import android.content.Context
import android.os.SystemClock
import android.util.Log
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import io.ktor.client.engine.HttpClientEngine
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.engine.loadFromAssets
import java.io.File
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.FieldPolicy
import org.gratisgis.field.core.network.FieldPolicyWire
import org.gratisgis.field.core.network.PortalInfo
import org.gratisgis.field.core.location.LocationSource
import org.gratisgis.field.core.location.CompositeLocationSource
import org.gratisgis.field.core.location.PlatformLocationSource
import org.gratisgis.field.device.gnss.BluetoothSppTransport
import org.gratisgis.field.device.gnss.EngineNmeaDecoder
import org.gratisgis.field.device.gnss.ExternalGnssSource
import org.gratisgis.field.device.gnss.GnssTransport
import org.gratisgis.field.device.gnss.InstrumentsEnvironment
import org.gratisgis.field.device.gnss.LinkKind
import org.gratisgis.field.device.gnss.PrefsReceiverStore
import org.gratisgis.field.device.gnss.ReceiverChoice
import org.gratisgis.field.device.gnss.RoomTrackStore
import org.gratisgis.field.device.gnss.TrackLogEnvironment
import org.gratisgis.field.device.gnss.TrackLogHost
import org.gratisgis.field.device.gnss.TrackStore
import org.gratisgis.field.device.gnss.Tracks
import org.gratisgis.field.device.gnss.UsbSerialTransport
import org.gratisgis.field.feature.auth.AuthSession
import org.gratisgis.field.feature.auth.KeystoreTokenStore
import org.gratisgis.field.feature.auth.TokenStore
import org.gratisgis.field.feature.camera.InMemoryPhotoResultHolder
import org.gratisgis.field.feature.camera.PhotoResultHolder
import org.gratisgis.field.feature.offline.OfflineEnvironment
import org.gratisgis.field.feature.offline.OfflineJobs
import org.gratisgis.field.feature.outbox.OutboxEnvironment
import org.gratisgis.field.ui.offline.AppOfflineEnvironment
import org.gratisgis.field.feature.sync.DrainContext
import org.gratisgis.field.feature.sync.DrainEnvironment
import org.gratisgis.field.feature.sync.DrainHost
import org.gratisgis.field.feature.sync.DrainScheduler
import org.gratisgis.field.feature.sync.SendMode
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.serialization.json.Json
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.database.TrackDao
import org.gratisgis.field.feature.map.Connectivity
import org.gratisgis.field.feature.map.MapRepository

/**
 * Process-wide singletons. The engine is loaded once at process start
 * and shared: it owns a native runtime, and every screen that needs a
 * decision about a form or a queued edit goes through the same one.
 * No DI framework yet; when the module count justifies one this is
 * the seam it replaces.
 */
private const val LOG_TAG = "GratisGISField"

class FieldApplication : Application() {

  private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)

  /** Downloads started from the offline areas screen; they carry on when the screen closes. */
  val offlineJobs: OfflineJobs = OfflineJobs(appScope)

  /**
   * The move of pick lists from their old shared keys to each person's own: every read of a pick list waits for it. True
   * when it succeeded; after a failure a read falls back to the shared copy for a collection its person owns.
   */
  @Volatile
  var pickListsMigrated: kotlinx.coroutines.Deferred<Boolean> = kotlinx.coroutines.CompletableDeferred(true)

  /** What the offline areas and account screens need from the app. */
  val offlineEnvironment: OfflineEnvironment by lazy { AppOfflineEnvironment(this) }

  /**
   * Test seam: what to do with a finished diagnostics file instead of
   * opening the share sheet (an emulator test cannot dismiss a chooser).
   */
  @Volatile
  internal var diagnosticsShare: ((Context, File) -> Unit)? = null

  /** Resolves once the bundle is verified and evaluated. A failure here
   *  is fatal to the app's purpose and surfaces on the first screen. */
  lateinit var engine: Deferred<FieldEngine>
    private set

  lateinit var auth: AuthSession
    private set

  lateinit var settings: PortalSettings
    private set

  lateinit var db: FieldDatabase
    private set

  /** Captured photos: app-private files under `filesDir/blobs` and their rows. */
  val blobStore: BlobStore by lazy { BlobStore(db, filesDir) }

  /** The camera's results by form question; see [PhotoResultHolder]. */
  val photoResults: PhotoResultHolder = InMemoryPhotoResultHolder()

  /** Whether the device has a network. Tests override it (the radio cannot be switched off from a test). */
  val connectivity: Connectivity by lazy { Connectivity(this) }

  /**
   * The device position, foreground only. The platform LocationManager
   * unless a test installs its own ([useLocationSource]).
   */
  val locationSource: LocationSource get() = locationOverride ?: mergedLocation

  private val platformLocation: LocationSource by lazy { PlatformLocationSource(this) }

  /**
   * The external GNSS receiver (G1): a Bluetooth or USB receiver the
   * person chose on the Location screen, read through the engine's
   * shared NMEA parser. It publishes nothing until one is chosen.
   */
  val gnssReceiver: ExternalGnssSource by lazy {
    ExternalGnssSource(
      store = PrefsReceiverStore(this),
      transport = { choice -> gnssTransportOverride?.invoke(choice) ?: if (choice.kind == LinkKind.USB) UsbSerialTransport(this) else BluetoothSppTransport(this) },
      decoder = { EngineNmeaDecoder(engine.await()) },
      elapsedMs = SystemClock::elapsedRealtime,
      wallMs = System::currentTimeMillis,
    )
  }

  /** The phone's GPS with the receiver on top: the receiver's fix while it flows, the phone's otherwise. */
  private val mergedLocation: LocationSource by lazy { CompositeLocationSource(platformLocation, gnssReceiver) }

  @Volatile
  private var gnssTransportOverride: ((ReceiverChoice) -> GnssTransport)? = null

  /** Test seam: a recorded NMEA log in place of a Bluetooth or USB link. Null restores the real ones. */
  internal fun useGnssTransport(factory: ((ReceiverChoice) -> GnssTransport)?) {
    gnssTransportOverride = factory
  }

  /** What the Location screen (design 1k) reads and changes. */
  val instruments: InstrumentsEnvironment by lazy {
    object : InstrumentsEnvironment {
      override val location: LocationSource get() = this@FieldApplication.locationSource
      override val receiver: ExternalGnssSource get() = gnssReceiver
      override val tracks: TrackDao get() = db.tracks()
      override fun trackOwner() = accountScope()?.let { org.gratisgis.field.device.gnss.TrackOwner(it.userId, it.portal) }
    }
  }

  @Volatile
  private var locationOverride: LocationSource? = null

  /** Test seam: a [org.gratisgis.field.core.location.ManualLocationSource] in place of the radio. Null restores the platform one. */
  internal fun useLocationSource(source: LocationSource?) {
    locationOverride?.stop()
    locationOverride = source
  }

  /** What the Map tab draws: Room plus the web map's order and basemap. */
  val mapRepository: MapRepository by lazy {
    MapRepository(db, File(filesDir, "map-cache"), { accountScope() }, { portal })
  }

  /** Utility networks: the on-phone engine and the copies kept for offline use. Starts nothing until first used. */
  val networks: org.gratisgis.field.ui.network.NetworkHost by lazy { org.gratisgis.field.ui.network.NetworkHost(this) }

  /** Where prepared basemap packages live: app-private, no permission. */
  val packageDir: File get() = File(filesDir, "offline-packages")

  /** The client for the portal the user connected to; null until
   *  discovery has run this process. */
  @Volatile
  var portal: PortalClient? = null
    private set

  /** A search index of a big layer is megabytes: it is let go only when the app is in the background and memory is low (taking a photo or leaving a screen keeps it), and read again when next needed. */
  override fun onTrimMemory(level: Int) {
    super.onTrimMemory(level)
    if (level >= android.content.ComponentCallbacks2.TRIM_MEMORY_BACKGROUND) org.gratisgis.field.feature.capture.PickSource.forgetIndexes()
  }

  override fun onCreate() {
    super.onCreate()
    org.gratisgis.field.feature.offline.DownloadKeepAliveHost.jobs = offlineJobs
    engine = appScope.async {
      try {
        FieldEngine.loadFromAssets(this@FieldApplication).also {
          // Greppable by ci/release-smoke.sh: proves the shrunk release
          // APK can still start QuickJS and evaluate the bundle.
          Log.i(LOG_TAG, "field engine loaded")
        }
      } catch (e: Throwable) {
        Log.e(LOG_TAG, "field engine failed to load", e)
        throw e
      }
    }
    settings = PortalSettings(this)
    // Only a managed phone whose organization asked for clearing watches for a removed account. Read once per launch.
    val managed = managedConfig()
    auth = AuthSession(
      KeystoreTokenStore(this),
      revocation = if (managed.clearsOnRevoke) org.gratisgis.field.feature.auth.RevocationWatch(settings.revocationStore) else null,
      onRevoked = ::onAccountRevoked,
      onEndSessionProblem = { android.util.Log.w("FieldApplication", "could not end the sign-in server session: $it") },
      onProviderSignInEnded = { providerSignInEnded.value = true },
    )
    db = FieldDatabase.open(this)
    // Pick lists saved under one key for everyone who used the phone go to the people who downloaded their collections.
    pickListsMigrated = appScope.async { org.gratisgis.field.feature.sync.PickListRefs.migrate(db) }
    startTrackLog()
    applyFieldPolicy()
    watchFieldPolicy()
    startBackgroundSync()
    watchHeldWork(managed)
    // Held photos of an edit the system killed, with no draft to lead back to them (#1367).
    appScope.launch { runCatching { blobStore.sweepOrphanedHeld(java.time.Instant.now().minus(java.time.Duration.ofDays(7))) } }
    appScope.launch { runCatching { blobStore.sweepUnfinishedRecordings(java.time.Instant.now().minus(java.time.Duration.ofHours(1))) } }
  }

  /**
   * The track log service finds the position source and the database
   * through [TrackLogHost], the same seam the sync worker uses. A track
   * left open by a killed process is closed at its last point.
   */
  private fun startTrackLog() {
    TrackLogHost.environment = object : TrackLogEnvironment {
      override val location: LocationSource get() = this@FieldApplication.locationSource
      override fun hasOwner() = accountScope() != null
      override fun ownerId() = accountScope()?.userId
      override fun storeFor(): TrackStore {
        val scope = accountScope()
        return RoomTrackStore(db.tracks(), scope?.userId, scope?.portal)
      }
    }
    appScope.launch { Tracks.closeInterrupted(db.tracks()) }
    // Records from the web with a picture too big for the phone's row window are made readable again.
    // Once per install and version, and only marked done after it finished, so a kill partway picks up again next launch.
    appScope.launch {
      val settings = getSharedPreferences("gratisgis.field.repairs", MODE_PRIVATE)
      if (!settings.getBoolean(OVERSIZED_ROWS_REPAIRED, false)) {
        val complete = runCatching { org.gratisgis.field.feature.sync.OversizedRows.repair(db).complete }.getOrDefault(false)
        // A row that can never be read must not make every launch scan the table: after a few launches it counts as dealt with.
        val tried = settings.getInt(OVERSIZED_ROWS_TRIES, 0) + 1
        if (complete || tried >= org.gratisgis.field.feature.sync.OversizedRows.TRIES) {
          settings.edit().putBoolean(OVERSIZED_ROWS_REPAIRED, true).apply()
        } else {
          settings.edit().putInt(OVERSIZED_ROWS_TRIES, tried).apply()
        }
      }
    }
  }

  private val _fieldPolicy = kotlinx.coroutines.flow.MutableStateFlow(FieldPolicy.DEFAULT)

  /** What this phone may do with voice and track logs right now: the portal's setting, made stricter by managed config. */
  val fieldPolicy: kotlinx.coroutines.flow.StateFlow<FieldPolicy> get() = _fieldPolicy

  /**
   * Works out the policy from what is stored on the phone (the last portal answer and the managed limits), so it holds
   * with no signal, and hands it to voice and the track log. Cheap; called at start, on resume and after a refresh.
   * Turning track logging off stops a recording in progress and keeps every recorded track until it is sent.
   */
  fun applyFieldPolicy() {
    val wire = settings.fieldPolicyJson
      ?.let { runCatching { Json { ignoreUnknownKeys = true }.decodeFromString(FieldPolicyWire.serializer(), it) }.getOrNull() }
      ?: settings.portalInfoJson
        ?.let { runCatching { Json { ignoreUnknownKeys = true }.decodeFromString(PortalInfo.serializer(), it) }.getOrNull() }
        ?.fieldPolicy
    val effective = FieldPolicy.fromPortal(wire).stricterThan(managedConfig().fieldLimits)
    _fieldPolicy.value = effective
    org.gratisgis.field.feature.forms.voice.VoicePolicy.allowed = effective.voiceAllowed
    org.gratisgis.field.feature.forms.voice.VoicePolicy.onDeviceOnly = effective.voiceOnDeviceOnly
    TrackLogHost.setAllowed(this, effective.trackLogs)
  }

  /** Remembers what the portal just said, then applies it. Used at sign-in and after each refresh online. */
  fun rememberFieldPolicy(info: PortalInfo) {
    settings.fieldPolicyJson = Json.encodeToString(FieldPolicyWire.serializer(), info.fieldPolicy ?: FieldPolicyWire())
    applyFieldPolicy()
  }

  /** The portal's version is read again with its policy: an upgraded or downgraded portal is noticed without a sign-in. */
  private fun rememberPortalVersion(fresh: PortalInfo) {
    val stored = settings.portalInfoJson
      ?.let { runCatching { Json { ignoreUnknownKeys = true }.decodeFromString(PortalInfo.serializer(), it) }.getOrNull() } ?: return
    val updated = stored.withVersionOf(fresh)
    if (updated != stored) settings.portalInfoJson = Json.encodeToString(PortalInfo.serializer(), updated)
  }

  /**
   * Asks the portal again whenever the phone comes online, so a changed setting arrives on the next refresh and not only
   * at the next sign-in. A portal that cannot be reached changes nothing: the last known policy stays. A portal that
   * predates the setting sends none, and the phone goes back to on, as before.
   */
  fun refreshFieldPolicy() {
    appScope.launch {
      val url = settings.portalUrl
      val info = runCatching { discover(url) }.getOrNull() ?: return@launch
      rememberPortalVersion(info)
      rememberFieldPolicy(info)
    }
  }

  private fun watchFieldPolicy() {
    appScope.launch {
      connectivity.online.collect { if (it) refreshFieldPolicy() }
    }
  }

  /**
   * Called after a queued row is thrown away from the Outbox, so what
   * hangs off it (a photo's file and its upload row) goes too. Camera
   * work registers here; nothing is registered until it does.
   */
  val discardHooks = CopyOnWriteArrayList<suspend (QueueEntity) -> Unit>()

  /** The record saved last, for the Undo bar. Cleared when the bar goes away. */
  data class LastCapture(
    val collectionId: String,
    val dataLayerId: String,
    val layerKey: String,
    val globalId: String,
    /** The names of questions the phone could not ask, so the record has no answer for them. Empty for most forms. */
    val leftBlank: List<String> = emptyList(),
    /** [android.os.SystemClock.elapsedRealtime] when it was saved, so the bar never outlives its window. */
    val atMs: Long = android.os.SystemClock.elapsedRealtime(),
  ) {
    companion object {
      /** How long Undo stays on offer after a save, and how long a "Right away" send is held for it. */
      const val WINDOW_MS = 10_000L
    }
  }

  val lastCapture = kotlinx.coroutines.flow.MutableStateFlow<LastCapture?>(null)

  /**
   * How long the background drain waits before sending: the setting's interval, and in any mode what is left of the
   * Undo window after a save, so "Right away" does not send the record before Undo has had its ten seconds.
   */
  private fun sendDelaySeconds(mode: Int): Long {
    val intervalS = SendMode.delayMinutes(mode) * 60
    val c = lastCapture.value ?: return intervalS
    val leftMs = LastCapture.WINDOW_MS - (android.os.SystemClock.elapsedRealtime() - c.atMs)
    val holdS = if (leftMs > 0) (leftMs + 999) / 1000 else 0L
    return maxOf(intervalS, holdS)
  }

  /**
   * Throws away the record just saved, if it is still waiting in the queue (not sent and not sending).
   * Its photos go with it, and it leaves the recent list. Returns false when it was already sent or is
   * being sent, so nothing is ever half undone.
   */
  suspend fun undoLastCapture(): Boolean {
    val c = lastCapture.value ?: return false
    val row = db.queue().forFeature(c.collectionId, c.dataLayerId, c.layerKey, c.globalId).firstOrNull { it.op == "insert" } ?: return false
    // Only this account's own record: a sign-out and another sign-in must not let the bar drop someone else's.
    if (accountScope()?.ownsQueueRow(row) != true) return false
    // An insert that may already be on the server is not ours to drop quietly.
    if (row.mayHaveReachedServer) return false
    if (db.queue().deleteUnlessSending(row.collectionId, row.id) != 1) return false
    db.submissions().delete(org.gratisgis.field.core.database.SubmissionEntity.idOf(row.collectionId, row.dataLayerId, row.layerKey, row.globalId))
    // Its photos go with it. Done here as well as by the discard hooks, so undo does not depend on them being registered.
    // The record is already gone, so a file error must not turn this into a reported failure.
    runCatching { accountScope()?.let { blobStore.deleteForFeature(it, row.collectionId, row.dataLayerId, row.layerKey, row.globalId) } }
    for (hook in discardHooks) hook(row)
    lastCapture.value = null
    return true
  }

  /** Unsent work kept on the phone after the portal removed accounts, one entry per account and portal. The sign-in screen shows it. */
  val heldWork = kotlinx.coroutines.flow.MutableStateFlow<List<org.gratisgis.field.feature.offline.HeldWork>>(emptyList())

  /** The account whose work holds a managed-portal switch, so a copy can be saved even when nobody is signed in. */
  @Volatile
  var switchScopeFallback: AccountScope? = null

  /** The held account whose rescue file is being saved, so the Outbox can find its work with nobody signed in. */
  @Volatile var heldRescueScope: AccountScope? = null

  private val revokeClear by lazy { org.gratisgis.field.feature.offline.RevokeClear(db, blobStore, pictures.keeper) }
  private val clearMutex = kotlinx.coroutines.sync.Mutex()

  /**
   * The portal confirmed, twice, that the signed-in account was removed. Runs before the session is signed out so the
   * account is still known. It first writes a marker saying which account is being cleared (so a kill halfway is resumed
   * at the next launch), then clears in the background and holds what was not sent.
   */
  private fun onAccountRevoked() {
    val scope = accountScope() ?: return
    val cfg = managedConfig()
    val host = runCatching { java.net.URI(settings.portalUrl).host }.getOrNull() ?: settings.portalUrl
    // Added to the accounts still to clear, not written over them: another account's clear may be waiting on a download.
    val marker = org.gratisgis.field.feature.offline.ClearingMarker(scope.userId, scope.portal, host, System.currentTimeMillis(), cfg.clearsUnsent)
    changeMarkers { org.gratisgis.field.feature.offline.ClearingMarker.add(it, marker) }
    appScope.launch { resumeClearing() }
  }

  private val markerLock = Any()

  /** Read, change and write the list of accounts to clear as one step, so two writers cannot lose each other's change. */
  private fun changeMarkers(change: (List<org.gratisgis.field.feature.offline.ClearingMarker>) -> List<org.gratisgis.field.feature.offline.ClearingMarker>) {
    synchronized(markerLock) {
      settings.clearingJson = org.gratisgis.field.feature.offline.ClearingMarker.encodeAll(change(org.gratisgis.field.feature.offline.ClearingMarker.decodeAll(settings.clearingJson)))
    }
  }

  /** Runs a clear that the marker says is under way. Safe to run again: collections already cleared are simply gone. */
  private suspend fun resumeClearing() { clearMutex.withLock {
    // Every account still to clear, one after the other; one added while a clear ran is found by the next pass. Each is tried
    // once per start: one whose clear keeps failing must not hold up the accounts behind it.
    val tried = mutableListOf<org.gratisgis.field.feature.offline.ClearingMarker>()
    while (true) {
      val marker = org.gratisgis.field.feature.offline.ClearingMarker.decodeAll(settings.clearingJson).firstOrNull { it !in tried } ?: break
      tried += marker
      try {
        // A kept edit still queued must land first, so the clearing deletes it and cannot be followed by a write.
        org.gratisgis.field.ui.details.EditDrafts.settle()
        // A recording by the account being cleared ends first, so its track is saved and then deleted with the rest.
        if (org.gratisgis.field.device.gnss.TrackOwnership.endsForClear(TrackLogHost.recordingOwner, marker.scope.userId)) runCatching { TrackLogHost.stopAndWait(this@FieldApplication) }
        val held = revokeClear.clearSynced(marker.scope, marker.portalHost, marker.clearUnsent, marker.sinceMs)
        clearSessionCaches()
        // Saved utility network copies are downloaded data of the account too.
        networks.removeAllFor(marker.scope.userId, marker.scope.portal)
        // Paths and areas drawn or walked for the account are its data too.
        org.gratisgis.field.ui.formcapture.ShapeDraftFile.removeOwned(File(filesDir, "shape-drafts"), "${marker.scope.userId}@${marker.scope.portal}")
        org.gratisgis.field.ui.home.CollectionPreviews(filesDir).clear()
        org.gratisgis.field.feature.map.PrefsLayerVisibilityStore(this@FieldApplication).clearAll()
        org.gratisgis.field.feature.map.PrefsCameraMemory(this@FieldApplication).clearAll()
        var list = org.gratisgis.field.feature.offline.HeldWork.without(heldWork.value, marker.scope)
        if (held != null) list = org.gratisgis.field.feature.offline.HeldWork.replace(list, held)
        saveHeld(list)
        // The held record is saved before the marker goes, so a kill in between only repeats the clear. Only this marker goes.
        changeMarkers { org.gratisgis.field.feature.offline.ClearingMarker.drop(it, marker) }
      } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
      } catch (e: Exception) {
        // appScope has no exception handler, so a database error here would end the app at every start. The marker stays,
        // the app opens, and the clear is tried again at the next start.
        android.util.Log.w("FieldApplication", "clearing a removed account failed; it is tried again at the next start", e)
      }
    }
  } }

  private fun saveHeld(list: List<org.gratisgis.field.feature.offline.HeldWork>) {
    settings.heldWorkJson = if (list.isEmpty()) null else org.gratisgis.field.feature.offline.HeldWork.encodeAll(list)
    heldWork.value = list
  }

  /** At launch: finish a clear that was cut short, show held work, wipe what is past its 14 days, and drop an account's held work when it signs in again. */
  private fun watchHeldWork(managed: org.gratisgis.field.feature.auth.ManagedConfig) {
    heldWork.value = org.gratisgis.field.feature.offline.HeldWork.decodeAll(settings.heldWorkJson)
    appScope.launch {
      resumeClearing()
      val now = System.currentTimeMillis()
      for (h in heldWork.value) if (h.clearUnsent && managed.clearsUnsent && now >= h.untilMs) finishHeld(h)
    }
    appScope.launch {
      auth.tokens.collect { t ->
        val back = heldWork.value.filter { it.userId == t?.subject }
        // The account is back (enabled again, or the person signed in as it): its held work sends as usual.
        if (back.isNotEmpty()) saveHeld(heldWork.value - back.toSet())
      }
    }
  }

  /** The person finished with one account's held work. Wiped when the organization asked for that, otherwise just hidden. */
  suspend fun finishHeld(held: org.gratisgis.field.feature.offline.HeldWork) { clearMutex.withLock {
    if (held.clearUnsent) {
      // A collection that is being sent right now is kept, and so is the record, until the next launch tries again.
      org.gratisgis.field.ui.details.EditDrafts.settle()
      if (revokeClear.clearHeld(held)) saveHeld(org.gratisgis.field.feature.offline.HeldWork.without(heldWork.value, held.scope))
    } else {
      saveHeld(org.gratisgis.field.feature.offline.HeldWork.replace(heldWork.value, held.copy(dismissed = true)))
    }
  } }

  /** What the Outbox screen and its tab badge need. */
  val outboxEnvironment: OutboxEnvironment = object : OutboxEnvironment {
    override val db: FieldDatabase get() = this@FieldApplication.db
    override fun accountScope(): AccountScope? {
      connectFromCache()
      // A held managed-portal switch, or held revoked-account work, is saved under the account that owns it, even though
      // nobody is signed in.
      return this@FieldApplication.accountScope() ?: switchScopeFallback ?: heldRescueScope
    }
    override suspend fun drainContext(): DrainContext? = this@FieldApplication.drainContext()
    override suspend fun onDiscarded(row: QueueEntity) {
      for (hook in discardHooks) hook(row)
      // A file only that write named has no place left: set it aside now, with no network.
      accountScope()?.let { runCatching { org.gratisgis.field.feature.sync.EntryFileSweep.local(db, blobStore, row.collectionId, it) } }
    }
    override suspend fun filedUnderAnotherAddress(): org.gratisgis.field.feature.outbox.FiledUnderAnotherAddress? {
      val scope = this@FieldApplication.accountScope() ?: return null
      val waiting = org.gratisgis.field.feature.sync.AddressMove.waiting(db, scope) ?: return null
      return org.gratisgis.field.feature.outbox.FiledUnderAnotherAddress(waiting.from.substringAfter("://").substringBefore('/'), waiting.items)
    }
    override suspend fun reviewFiledUnderAnotherAddress() = lookForMovedWork(includeKept = true)
    override suspend fun otherVersionKept(): org.gratisgis.field.feature.outbox.FiledUnderAnotherAddress? {
      val scope = this@FieldApplication.accountScope() ?: return null
      val other = org.gratisgis.field.feature.sync.AddressMove.otherVersions(db, scope) ?: return null
      return org.gratisgis.field.feature.outbox.FiledUnderAnotherAddress(other.from.substringAfter("://").substringBefore('/'), other.records)
    }
    override suspend fun switchToOtherVersion(): Int {
      val scope = this@FieldApplication.accountScope() ?: return 0
      val other = org.gratisgis.field.feature.sync.AddressMove.otherVersions(db, scope) ?: return 0
      return org.gratisgis.field.feature.sync.AddressMove.switchVersions(db, scope, other.from, org.gratisgis.field.ui.details.EditDrafts.openKeys()).open
    }
    override suspend fun deletePhoto(blobId: String) = blobStore.delete(blobId)
    override suspend fun rowsWaitingForParent(rows: List<QueueEntity>): Set<String> =
      org.gratisgis.field.feature.sync.ParentWait.heldRowIds(db, engine.await(), rows)
    override fun observeOnline() = connectivity.online
    override fun observeSendMinutes() = settings.sendMinutesFlow
    // Under the diagnostics cache folder, which the share sheet's FileProvider already covers.
    override val rescueDir: File get() = File(cacheDir, "diagnostics/rescue")
    override fun shareRescueFiles(files: List<File>) {
      val app = this@FieldApplication
      val uris = ArrayList(files.map { androidx.core.content.FileProvider.getUriForFile(app, "${app.packageName}.diagnostics", it) })
      val send = android.content.Intent(android.content.Intent.ACTION_SEND_MULTIPLE).apply {
        type = "application/zip"
        putParcelableArrayListExtra(android.content.Intent.EXTRA_STREAM, uris)
        clipData = uris.drop(1).fold(android.content.ClipData.newRawUri("", uris.first())) { clip, uri -> clip.apply { addItem(android.content.ClipData.Item(uri)) } }
        addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
      app.startActivity(android.content.Intent.createChooser(send, null).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK))
    }
  }

  /**
   * Background drain: the worker finds its pieces through [DrainHost],
   * and a new queued row (or the app starting with rows waiting)
   * schedules it. The count query re-emits on every change to the
   * queue table, so every caller that queues an edit is covered
   * without knowing about the worker.
   */
  private fun startBackgroundSync() {
    DrainHost.environment = DrainEnvironment {
      if (!backgroundDrainEnabled) return@DrainEnvironment null
      drainContext()
    }
    // Photos are deleted with the insert that was thrown away from the Outbox.
    discardHooks += { row ->
      if (row.op == "insert") {
        accountScope()?.let { blobStore.deleteForFeature(it, row.collectionId, row.dataLayerId, row.layerKey, row.globalId) }
      }
    }
    // The photos of an update that was thrown away go too, unless another
    // queued edit of the same feature still has its own. Layer attachments stay.
    discardHooks += { row ->
      if (row.op == "update") {
        val others = db.queue().forFeature(row.collectionId, row.dataLayerId, row.layerKey, row.globalId)
        if (others.none { it.id != row.id }) {
          accountScope()?.let { blobStore.deleteFormPhotosForFeature(it, row.collectionId, row.dataLayerId, row.layerKey, row.globalId) }
        }
      }
    }
    // A worker that found nobody signed in ended with success, so signing in again (the owner of
    // edits left in the queue by a sign-out or an expired session) has to start a drain itself.
    appScope.launch {
      auth.tokens.map { it?.subject }.distinctUntilChanged().filterNotNull().collect {
        if (backgroundDrainEnabled && settings.sendMinutes != SendMode.MANUAL) DrainScheduler.restart(this@FieldApplication, sendDelaySeconds(settings.sendMinutes))
      }
    }
    // Photos and opened files fetched with someone's session are not kept for whoever holds the phone next, whether
    // the person signed out or the session was found dead.
    appScope.launch {
      auth.tokens.map { it == null }.distinctUntilChanged().filter { it }.collect { clearSessionCaches() }
    }
    // A recording belongs to the person who started it. A session that ends by itself does not stop it (the person may be
    // walking a line); someone else signing in does, and the track is saved under the person who made it.
    // The stop also runs inside the sign-in itself, before the new tokens are stored, so no position of the new person
    // lands in the old track in between.
    // A walk of a path or area follows the same rule: an expired session lets it go on, someone else signing in ends it.
    auth.beforeSignIn = { subject ->
      runCatching { TrackLogHost.stopIfNotFor(this@FieldApplication, subject) }
      runCatching { org.gratisgis.field.feature.capture.ShapeWalker.stopIfNotFor(subject) }
    }
    appScope.launch {
      auth.tokens.map { it?.subject }.distinctUntilChanged().filterNotNull().collect { subject ->
        runCatching { TrackLogHost.stopIfNotFor(this@FieldApplication, subject) }
        runCatching { org.gratisgis.field.feature.capture.ShapeWalker.stopIfNotFor(subject) }
      }
    }
    // Look for work filed under another address each time someone is signed in and the phone is online (so a look that
    // found no connection is made again).
    appScope.launch {
      kotlinx.coroutines.flow.combine(auth.tokens.map { it?.subject }.distinctUntilChanged(), connectivity.online) { subject, online -> subject to online }
        .distinctUntilChanged()
        .collect { (subject, online) ->
          // A question belongs to the person it was asked of: any change of who is signed in, even straight from one person
          // to another, takes it away, and the new person is looked at on their own.
          if (addressOffer.value?.userId != subject) addressOffer.value = null
          if (subject != null && online) runCatching { lookForMovedWork() }
        }
    }
    // A submit queues the record and then deletes its draft. A kill between the two leaves a draft for
    // a record that is already queued, which would be sent a second time if it were resumed and submitted.
    appScope.launch {
      try {
        runCatching { reconcileDrafts() }
      } finally {
        draftsReconciled.complete(Unit)
      }
    }
    appScope.launch {
      // Queued rows, and layer attachments waiting on their own (a
      // form's photos go with its insert, so its queue row covers them).
      var last = 0
      var lastMode = settings.sendMinutes
      kotlinx.coroutines.flow.combine(
        db.queue().observeSendableCount(),
        db.blobs().observeSendableCount(),
        db.attachmentDeletes().observeSendableCount(),
        settings.sendMinutesFlow,
      ) { rows, files, deletes, mode -> (rows + files + deletes) to mode }.collect { (n, mode) ->
        val more = n > last
        last = n
        val modeChanged = mode != lastMode
        lastMode = mode
        if (!backgroundDrainEnabled) return@collect
        when {
          // Manual: nothing is sent until Sync now in the Outbox. Rows stay queued whatever the mode.
          mode == SendMode.MANUAL -> DrainScheduler.cancelWaiting(this@FieldApplication)
          // New work restarts a drain that is only waiting out a backoff; the same work does not.
          // A changed mode replaces a drain waiting under the old one, so a switch to "now" does not sit out the old delay.
          n > 0 && modeChanged -> DrainScheduler.cancelWaiting(this@FieldApplication).also { DrainScheduler.enqueue(this@FieldApplication, sendDelaySeconds(mode)) }
          n > 0 && more -> DrainScheduler.restart(this@FieldApplication, sendDelaySeconds(mode))
          n > 0 -> DrainScheduler.enqueue(this@FieldApplication, sendDelaySeconds(mode))
        }
      }
    }
  }

  /** Completes once the start-up clean-up of drafts has run (whether or not it found any); background sends wait for it. */
  private val draftsReconciled = kotlinx.coroutines.CompletableDeferred<Unit>()

  /** Delete drafts whose record is already queued as an insert (the app was killed between the two steps of a submit). */
  suspend fun reconcileDrafts() {
    for (d in db.drafts().all()) {
      val dataLayerId = d.dataLayerId ?: continue
      val layerKey = d.layerKey ?: continue
      if (db.queue().forFeature(d.collectionId, dataLayerId, layerKey, d.id).any { it.op == "insert" }) db.drafts().delete(d.id)
    }
  }

  /**
   * Whether queued rows are sent in the background. Always true in the
   * app. The emulator tests turn it off (FixtureSession) so a test that
   * inspects the queue is not racing a worker; the Outbox tests turn it
   * on.
   */
  @Volatile
  var backgroundDrainEnabled: Boolean = true

  /**
   * The pieces one drain needs for whoever is signed in, built from
   * the cached discovery when no screen has connected yet (WorkManager
   * can start the process with no UI). Null when nobody is signed in or
   * no portal is known.
   */
  suspend fun drainContext(): DrainContext? {
    // Every send starts here (the background one, the Outbox's Sync now, a moved record): one that finishes before the
    // start-up clean-up has looked would leave a draft of an already sent record behind.
    kotlinx.coroutines.withTimeoutOrNull(DRAFT_RECONCILE_WAIT_MS) { draftsReconciled.await() }
    val client = connectFromCache() ?: return null
    val scope = accountScope() ?: return null
    return DrainContext(db, engine.await(), client, scope, blobStore) { accountScope() == it }
  }

  @Synchronized
  private fun connectFromCache(): PortalClient? {
    portal?.let { return it }
    val info = settings.portalInfoJson
      ?.let { runCatching { Json { ignoreUnknownKeys = true }.decodeFromString(PortalInfo.serializer(), it) }.getOrNull() }
      ?: return null
    return connect(info)
  }

  /**
   * The pictures of image questions: kept per account under `filesDir/form-pictures`, read with a client that carries no
   * credentials unless the address is under the portal's own API (then the signed-in client reads it).
   */
  val pictures: org.gratisgis.field.pictures.FormPictures by lazy {
    val fetcher = org.gratisgis.field.core.network.PictureFetcher()
    org.gratisgis.field.pictures.FormPictures(
      org.gratisgis.field.pictures.PictureCache(
        root = File(filesDir, "form-pictures"),
        account = { accountScope()?.let { org.gratisgis.field.feature.sync.PictureAccount.key(it.userId, it.portal) } },
        apiBaseUrl = { portal?.apiBaseUrl },
        signedIn = { url, max ->
          try {
            portal?.getBytes(url, max)
          } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
          } catch (e: Exception) {
            null
          }
        },
        plain = { url, max -> fetcher.fetch(url, max) },
      ),
    )
  }

  /**
   * Work of this person filed under another address of what may be the same portal, offered once the new address has shown it
   * knows the collection and lets this account do what the work needs. Nothing moves until the person says so.
   */
  val addressOffer = kotlinx.coroutines.flow.MutableStateFlow<org.gratisgis.field.feature.sync.AddressMove.Offer?>(null)
  private val addressLook = kotlinx.coroutines.sync.Mutex()

  /** Look for unsent work filed under another address. Changes nothing when offline or when nothing passes the new address's check. */
  suspend fun lookForMovedWork(includeKept: Boolean = false) {
    if (addressOffer.value != null) return
    addressLook.withLock {
      val scope = accountScope() ?: return
      val client = connectFromCache() ?: return
      val found = runCatching {
        org.gratisgis.field.feature.sync.AddressMove.find(db, scope, includeKept) { client.checkFieldAccess(it) }
      }.getOrNull()
      // The person may have signed out or switched while the new address was being asked.
      if (found is org.gratisgis.field.feature.sync.AddressMove.Found.Ask && accountScope() == scope) addressOffer.value = found.offer
    }
  }

  suspend fun moveWorkHere(offer: org.gratisgis.field.feature.sync.AddressMove.Offer) {
    val scope = accountScope()
    addressOffer.value = null
    // The question belongs to the person it was asked of: checked again here, not only when it was made.
    if (!org.gratisgis.field.feature.sync.AddressMove.isFor(offer, scope) || scope == null) return
    org.gratisgis.field.feature.sync.AddressMove.apply(db, scope, offer)
    // What moved can send now.
    runCatching { drainContext()?.let { org.gratisgis.field.feature.sync.DrainAll.run(it, manual = true) } }
  }

  suspend fun keepWorkWhereItIs(offer: org.gratisgis.field.feature.sync.AddressMove.Offer) {
    addressOffer.value = null
    accountScope()?.takeIf { org.gratisgis.field.feature.sync.AddressMove.isFor(offer, it) }
      ?.let { org.gratisgis.field.feature.sync.AddressMove.keep(db, it, offer.from) }
  }

  /** The person signed out themselves: a recording of theirs ends and is saved under them. */
  fun endTrackRecording() {
    if (TrackLogHost.recording.value != null) runCatching { TrackLogHost.stop(this) }
  }

  /** Set when the portal said the person's provider sign-in ended and the phone signed them out; the sign-in screen says so once. */
  val providerSignInEnded = kotlinx.coroutines.flow.MutableStateFlow(false)

  /** The names of features picked from the portal, kept for forms opened offline (see [org.gratisgis.field.feature.capture.PickNames]). */
  val pickNames: org.gratisgis.field.feature.capture.PickNames by lazy {
    org.gratisgis.field.feature.capture.PickNames(File(filesDir, "pick-names.json"))
  }

  /** Whose names those are: the signed-in person on the connected portal, or null with nobody. */
  fun pickAccount(): String? = accountScope()?.let { "${it.userId}|${it.portal}" }

  /** Copies of other people's photos, opened attachments and rescue zips, which live in the cache folder. */
  fun clearSessionCaches() {
    pickNames.clear()
    // The pick list's search indexes are built from this account's copy of a layer.
    org.gratisgis.field.feature.capture.PickSource.forgetIndexes()
    pictures.clearAll()
    org.gratisgis.field.ui.details.PhotoBitmaps.clearCache(this)
    org.gratisgis.field.ui.details.AttachedFiles.clear(this)
    File(cacheDir, "diagnostics/rescue").deleteRecursively()
  }

  /**
   * Who the device works for right now, or null when nobody is signed
   * in or no portal is connected. Cached collections, drafts and queued
   * edits are shown and sent only within this scope.
   */
  fun accountScope(): AccountScope? {
    val userId = auth.tokens.value?.subject ?: return null
    val client = portal ?: return null
    return AccountScope(userId, AccountScope.portalKey(client.apiBaseUrl))
  }

  /**
   * Set only by instrumented tests (see [useTestPortal]). Null means the
   * real network. A factory, because every client closes its engine
   * with itself and the fixture must outlive each one.
   */
  @Volatile
  private var testEngine: (() -> HttpClientEngine)? = null

  fun connect(info: PortalInfo): PortalClient {
    portal?.close()
    val client = testEngine?.let { PortalClient(info.api.baseUrl, auth, it()) }
      ?: PortalClient(info.api.baseUrl, auth)
    return client.also { portal = it }
  }

  /**
   * What device management has pushed (portal address, lock). Read on every call because the organization
   * can change it while the app is installed; a test can set [testManagedConfig] instead.
   */
  fun managedConfig(): org.gratisgis.field.feature.auth.ManagedConfig {
    testManagedConfig?.let { return it }
    val rm = getSystemService(Context.RESTRICTIONS_SERVICE) as? android.content.RestrictionsManager
      ?: return org.gratisgis.field.feature.auth.ManagedConfig.NONE
    val bundle = runCatching { rm.applicationRestrictions }.getOrNull() ?: return org.gratisgis.field.feature.auth.ManagedConfig.NONE
    return org.gratisgis.field.feature.auth.ManagedConfig.parse { key -> bundle.get(key) }
  }

  @Volatile
  internal var testManagedConfig: org.gratisgis.field.feature.auth.ManagedConfig? = null

  /** `GET /api/portal-info` through whichever engine the process uses. */
  suspend fun discover(portalUrl: String): PortalInfo =
    testEngine?.let { PortalClient.discover(portalUrl, it()) } ?: PortalClient.discover(portalUrl)

  /**
   * Test seam for the emulator tests in androidTest: point the app at a
   * recorded portal instead of the network, with a given session, and
   * start from the cached portal the way a returning user would. Must
   * be called before MainActivity launches. Not used by the app itself.
   */
  internal fun useTestPortal(
    portalUrl: String,
    portalInfoJson: String?,
    tokenStore: TokenStore,
    engineFactory: () -> HttpClientEngine,
  ) {
    testEngine = engineFactory
    portal?.close()
    portal = null
    auth = AuthSession(tokenStore, engine = engineFactory())
    settings.portalUrl = portalUrl
    settings.portalInfoJson = portalInfoJson
  }
}

/** Non-secret preferences: which portal this device talks to. */
class PortalSettings(context: Context) {
  private val prefs = context.getSharedPreferences("gratisgis.field.settings", Context.MODE_PRIVATE)

  /** The portal this phone signs in to. Blank on a new install: the sign-in screen asks, and offers the public demo by name. */
  var portalUrl: String
    get() = prefs.getString("portalUrl", "") ?: ""
    set(value) = prefs.edit().putString("portalUrl", value.trim().trimEnd('/')).apply()

  /** Unsent work held after the portal removed accounts (see HeldWork), as a JSON list. */
  var heldWorkJson: String?
    get() = prefs.getString("heldWork", null)
    set(value) = prefs.edit().putString("heldWork", value).commit().let { }

  /** An account whose data is being cleared (see ClearingMarker). Written with commit: it must be on disk before any delete. */
  var clearingJson: String?
    get() = prefs.getString("clearing", null)
    set(value) = prefs.edit().putString("clearing", value).commit().let { }

  /** When the portal first said an account was removed, and whose it was, so a second look can follow (see RevocationWatch). */
  val revocationStore = object : org.gratisgis.field.feature.auth.RevocationStore {
    override var sighting: org.gratisgis.field.feature.auth.Sighting?
      get() = if (prefs.contains("revocationAt")) {
        prefs.getString("revocationAccount", null)?.let { org.gratisgis.field.feature.auth.Sighting(prefs.getLong("revocationAt", 0L), it) }
      } else null
      set(value) = prefs.edit().apply {
        if (value == null) remove("revocationAt").remove("revocationAccount")
        else putLong("revocationAt", value.atMs).putString("revocationAccount", value.account)
      }.apply()
  }

  /** The managed portal address this phone last applied, so a person's own edit survives until the organization changes it. */
  var lastManagedPortal: String?
    get() = prefs.getString("lastManagedPortal", null)
    set(value) = prefs.edit().putString("lastManagedPortal", value).apply()

  /** The sign-in server this phone last signed in through for a portal, so a changed one is asked about. */
  fun trustedIssuer(portalUrl: String): String? = prefs.getString("trustedIssuer:" + portalKey(portalUrl), null)

  fun trustIssuer(portalUrl: String, issuer: String) {
    prefs.edit().putString("trustedIssuer:" + portalKey(portalUrl), issuer).apply()
  }

  private fun portalKey(url: String) = url.trim().trimEnd('/').lowercase()

  /** Portals signed in to before on this phone (no secrets), for one-tap switching. */
  var savedPortalsJson: String?
    get() = prefs.getString("savedPortals", null)
    set(value) = prefs.edit().putString("savedPortals", value).apply()

  /** Cached discovery for the portal above, so a cold start offline
   *  still knows the issuer and API base. */
  /** The portal's last word on voice and track logs (see FieldPolicy), kept apart so a refresh can update just this. */
  var fieldPolicyJson: String?
    get() = prefs.getString("fieldPolicy", null)
    set(value) = prefs.edit().putString("fieldPolicy", value).apply()

  var portalInfoJson: String?
    get() = prefs.getString("portalInfo", null)
    set(value) = prefs.edit().putString("portalInfo", value).apply()

  private val _leftHanded = kotlinx.coroutines.flow.MutableStateFlow(prefs.getBoolean("leftHanded", false))

  /** Whether the thumb stack sits at the bottom left. Per device, as the web field app keeps it. */
  val leftHandedFlow: kotlinx.coroutines.flow.StateFlow<Boolean> = _leftHanded

  var leftHanded: Boolean
    get() = _leftHanded.value
    set(value) {
      prefs.edit().putBoolean("leftHanded", value).apply()
      _leftHanded.value = value
    }

  private val _themeMode = kotlinx.coroutines.flow.MutableStateFlow(
    runCatching { org.gratisgis.field.core.design.ThemeMode.valueOf(prefs.getString("themeMode", null) ?: "") }
      .getOrDefault(org.gratisgis.field.core.design.ThemeMode.System),
  )

  /** Light, dark or follow the phone. Per device: an automatic switch to dark at noon in a shadow is a real failure. */
  val themeModeFlow: kotlinx.coroutines.flow.StateFlow<org.gratisgis.field.core.design.ThemeMode> = _themeMode

  var themeMode: org.gratisgis.field.core.design.ThemeMode
    get() = _themeMode.value
    set(value) {
      prefs.edit().putString("themeMode", value.name).apply()
      _themeMode.value = value
    }

  private val _snapToFeatures = kotlinx.coroutines.flow.MutableStateFlow(prefs.getBoolean("snapToFeatures", true))

  /** The placement pin snaps onto nearby features' vertices and edges. On unless switched off. */
  val snapToFeaturesFlow: kotlinx.coroutines.flow.StateFlow<Boolean> = _snapToFeatures

  var snapToFeatures: Boolean
    get() = _snapToFeatures.value
    set(value) {
      prefs.edit().putBoolean("snapToFeatures", value).apply()
      _snapToFeatures.value = value
    }

  private val _keepScreenOn = kotlinx.coroutines.flow.MutableStateFlow(prefs.getBoolean("keepScreenOn", false))

  /** Keeps the screen awake while the app is open, so a phone propped up at a site does not lock mid-form. */
  val keepScreenOnFlow: kotlinx.coroutines.flow.StateFlow<Boolean> = _keepScreenOn

  var keepScreenOn: Boolean
    get() = _keepScreenOn.value
    set(value) {
      prefs.edit().putBoolean("keepScreenOn", value).apply()
      _keepScreenOn.value = value
    }

  private val _saveToGallery = kotlinx.coroutines.flow.MutableStateFlow(prefs.getBoolean("saveToGallery", false))

  /** A photo taken in the app is also copied to the phone's gallery. Off unless switched on; the app keeps its own copy either way. */
  val saveToGalleryFlow: kotlinx.coroutines.flow.StateFlow<Boolean> = _saveToGallery

  var saveToGallery: Boolean
    get() = _saveToGallery.value
    set(value) {
      prefs.edit().putBoolean("saveToGallery", value).apply()
      _saveToGallery.value = value
    }

  private val _gpsRequiredM = kotlinx.coroutines.flow.MutableStateFlow(
    prefs.getFloat("gpsRequiredM", -1f).takeIf { it > 0f }?.toDouble(),
  )

  /**
   * A stricter GPS accuracy than the collection asks for, in metres, on this device only. Null for none.
   * Looser than a collection's requirement has no effect: the shared rule takes the smaller.
   */
  val gpsRequiredMFlow: kotlinx.coroutines.flow.StateFlow<Double?> = _gpsRequiredM

  var gpsRequiredM: Double?
    get() = _gpsRequiredM.value
    set(value) {
      prefs.edit().apply { if (value == null) remove("gpsRequiredM") else putFloat("gpsRequiredM", value.toFloat()) }.apply()
      _gpsRequiredM.value = value
    }

  /** The streaming vertex spacing chosen on this device (distance in metres, time in ms, metres or feet). */
  val streamSpacing = object : org.gratisgis.field.feature.capture.StreamSpacingStore {
    override fun load(): org.gratisgis.field.feature.capture.SavedSpacing? {
      if (!prefs.contains("streamDistanceM") && !prefs.contains("streamIntervalMs")) return null
      return org.gratisgis.field.feature.capture.SavedSpacing(
        distanceM = prefs.getFloat("streamDistanceM", -1f).takeIf { it > 0f }?.toDouble(),
        intervalMs = prefs.getLong("streamIntervalMs", -1L).takeIf { it > 0L },
        feet = if (prefs.contains("streamFeet")) prefs.getBoolean("streamFeet", false) else null,
      )
    }

    override fun save(spacing: org.gratisgis.field.feature.capture.SavedSpacing) {
      prefs.edit().apply {
        spacing.distanceM?.let { putFloat("streamDistanceM", it.toFloat()) } ?: remove("streamDistanceM")
        spacing.intervalMs?.let { putLong("streamIntervalMs", it) } ?: remove("streamIntervalMs")
        spacing.feet?.let { putBoolean("streamFeet", it) } ?: remove("streamFeet")
      }.apply()
    }
  }

  private val _sendMinutes = kotlinx.coroutines.flow.MutableStateFlow(SendMode.clean(prefs.getInt("sendMinutes", SendMode.IMMEDIATE)))

  /** How queued records are sent: [SendMode.IMMEDIATE], every N minutes, or [SendMode.MANUAL]. Records are queued either way. */
  val sendMinutesFlow: kotlinx.coroutines.flow.StateFlow<Int> = _sendMinutes

  var sendMinutes: Int
    get() = _sendMinutes.value
    set(value) {
      val v = SendMode.clean(value)
      prefs.edit().putInt("sendMinutes", v).apply()
      _sendMinutes.value = v
    }
}

/** Set once the launch repair of rows too big for the row window has finished (see OversizedRows); bump the number to run it again. */
private const val OVERSIZED_ROWS_REPAIRED = "oversized_rows_repaired_v1"
private const val OVERSIZED_ROWS_TRIES = "oversized_rows_repair_tries_v1"

/** The longest a background send waits for the start-up clean-up of drafts before it goes ahead without it. */
private const val DRAFT_RECONCILE_WAIT_MS = 15_000L
