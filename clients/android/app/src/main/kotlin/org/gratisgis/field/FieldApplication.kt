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
import io.ktor.client.engine.HttpClientEngine
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.engine.loadFromAssets
import java.io.File
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalInfo
import org.gratisgis.field.feature.auth.AuthSession
import org.gratisgis.field.feature.auth.KeystoreTokenStore
import org.gratisgis.field.feature.auth.TokenStore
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

  /** Whether the device has a network. Tests override it (the radio cannot be switched off from a test). */
  val connectivity: Connectivity by lazy { Connectivity(this) }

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
