// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.offline

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.feature.offline.DiagnosticsInfo
import org.gratisgis.field.feature.offline.OfflineEnvironment
import org.gratisgis.field.feature.offline.OfflineJobs
import org.gratisgis.field.feature.sync.OfflineDownloader
import java.io.File
import java.net.URI
import java.util.Locale

/** What the offline areas and account screens need, from the one [FieldApplication]. */
class AppOfflineEnvironment(private val app: FieldApplication) : OfflineEnvironment {
  override val db: FieldDatabase get() = app.db
  override val jobs: OfflineJobs get() = app.offlineJobs
  override val online: StateFlow<Boolean> get() = app.connectivity.online

  override fun accountScope(): AccountScope? = app.accountScope()

  override val photoFolder: File get() = File(app.filesDir, "blobs")
  override val packageFolder: File get() = app.packageDir

  override fun portal(): PortalClient? = app.portal

  override suspend fun downloader(): OfflineDownloader? {
    val client = app.portal ?: return null
    // The version the portal reported when this phone last signed in: an older one never sends the layer refusal codes.
    val version = app.settings.portalInfoJson
      ?.let { runCatching { kotlinx.serialization.json.Json { ignoreUnknownKeys = true }.decodeFromString(org.gratisgis.field.core.network.PortalInfo.serializer(), it) }.getOrNull() }
      ?.version
    return OfflineDownloader(
      client, app.db, app.engine.await(), app.packageDir, app.pictures.keeper,
      portalSendsLayerCodes = org.gratisgis.field.feature.sync.OfflineDownloadRules.sendsLayerCodes(version),
    )
  }

  override fun signedInName(): String? = app.auth.tokens.value?.let { it.username ?: it.subject }

  override fun portalHost(): String? = app.portal?.apiBaseUrl?.let { runCatching { URI(it).host }.getOrNull() }

  override suspend fun diagnosticsInfo(): DiagnosticsInfo = DiagnosticsInfo(
    appVersion = versionName(app),
    engineVersion = runCatching { app.engine.await().info.engineVersion }.getOrNull(),
    androidRelease = "${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})",
    device = "${Build.MANUFACTURER} ${Build.MODEL}",
    locale = Locale.getDefault().toLanguageTag(),
    portalHost = portalHost(),
    online = online.value,
  )

  /**
   * The app's own log lines. Android shows an app only its own logcat
   * (no permission, and nothing from other apps), so no filter is needed.
   */
  override suspend fun recentLog(maxLines: Int): List<String> = withContext(Dispatchers.IO) {
    runCatching {
      val process = ProcessBuilder("logcat", "-d", "-t", maxLines.toString())
        .redirectErrorStream(true)
        .start()
      process.inputStream.bufferedReader().use { it.readLines() }.takeLast(maxLines)
    }.getOrDefault(emptyList())
  }

  override val diagnosticsDir: File get() = File(app.cacheDir, "diagnostics")

  override fun shareDiagnostics(file: File) {
    app.diagnosticsShare?.let { return it(app, file) }
    val uri = FileProvider.getUriForFile(app, "${app.packageName}.diagnostics", file)
    val send = Intent(Intent.ACTION_SEND).apply {
      type = "text/plain"
      putExtra(Intent.EXTRA_STREAM, uri)
      putExtra(Intent.EXTRA_SUBJECT, "GratisGIS Field diagnostics")
      clipData = ClipData.newRawUri("", uri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    app.startActivity(Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
  }

  private fun versionName(context: Context): String =
    runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull() ?: "unknown"
}
