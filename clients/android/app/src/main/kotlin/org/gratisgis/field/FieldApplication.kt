// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.app.Application
import android.content.Context
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import io.ktor.client.engine.HttpClientEngine
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobStore
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.engine.loadFromAssets
import java.io.File
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalInfo
import org.gratisgis.field.core.location.LocationSource
import org.gratisgis.field.core.location.PlatformLocationSource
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
import java.util.concurrent.CopyOnWriteArrayList
import kotlinx.serialization.json.Json
import org.gratisgis.field.core.database.QueueEntity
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
  val locationSource: LocationSource get() = locationOverride ?: platformLocation

  private val platformLocation: LocationSource by lazy { PlatformLocationSource(this) }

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

  /** Where prepared basemap packages live: app-private, no permission. */
  val packageDir: File get() = File(filesDir, "offline-packages")

  /** The client for the portal the user connected to; null until
   *  discovery has run this process. */
  @Volatile
  var portal: PortalClient? = null
    private set

  override fun onCreate() {
    super.onCreate()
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
    auth = AuthSession(KeystoreTokenStore(this))
    db = FieldDatabase.open(this)
    startBackgroundSync()
  }

  /**
   * Called after a queued row is thrown away from the Outbox, so what
   * hangs off it (a photo's file and its upload row) goes too. Camera
   * work registers here; nothing is registered until it does.
   */
  val discardHooks = CopyOnWriteArrayList<suspend (QueueEntity) -> Unit>()

  /** What the Outbox screen and its tab badge need. */
  val outboxEnvironment: OutboxEnvironment = object : OutboxEnvironment {
    override val db: FieldDatabase get() = this@FieldApplication.db
    override fun accountScope(): AccountScope? {
      connectFromCache()
      return this@FieldApplication.accountScope()
    }
    override suspend fun drainContext(): DrainContext? = this@FieldApplication.drainContext()
    override suspend fun onDiscarded(row: QueueEntity) {
      for (hook in discardHooks) hook(row)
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
    DrainHost.environment = DrainEnvironment { if (backgroundDrainEnabled) drainContext() else null }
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
    appScope.launch {
      // Queued rows, and layer attachments waiting on their own (a
      // form's photos go with its insert, so its queue row covers them).
      kotlinx.coroutines.flow.combine(db.queue().observeSendableCount(), db.blobs().observeSendableCount()) { rows, files -> rows + files }.collect { n ->
        if (n > 0 && backgroundDrainEnabled) DrainScheduler.enqueue(this@FieldApplication)
      }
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
    val client = connectFromCache() ?: return null
    val scope = accountScope() ?: return null
    return DrainContext(db, engine.await(), client, scope, blobStore)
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

  var portalUrl: String
    get() = prefs.getString("portalUrl", DEFAULT_PORTAL_URL) ?: DEFAULT_PORTAL_URL
    set(value) = prefs.edit().putString("portalUrl", value.trim().trimEnd('/')).apply()

  /** Cached discovery for the portal above, so a cold start offline
   *  still knows the issuer and API base. */
  var portalInfoJson: String?
    get() = prefs.getString("portalInfo", null)
    set(value) = prefs.edit().putString("portalInfo", value).apply()

  companion object {
    const val DEFAULT_PORTAL_URL = "https://demo.gratisgis.org"
  }
}
