// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.QueueEntity
import java.io.File
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/** What the app knows about itself and the device. The app fills it in. */
data class DiagnosticsInfo(
  val appVersion: String,
  val engineVersion: Int?,
  val androidRelease: String,
  val device: String,
  val locale: String,
  val portalHost: String?,
  val online: Boolean,
)

/**
 * The "Share diagnostics" file (decision D10: no analytics and no crash
 * service, so a person who has a problem sends this one text file
 * themselves). It says how the app and the device are doing and what is
 * waiting to send. It never holds what a person collected: no feature
 * values, no places, no photo names, no account name and no token.
 */
object Diagnostics {

  /** How many files stay in the diagnostics folder; older ones are removed when a new one is written. */
  const val KEEP_FILES = 3

  fun report(
    info: DiagnosticsInfo,
    now: Instant,
    storage: StorageReport,
    collectionCount: Int,
    queue: List<QueueEntity>,
    blobs: List<BlobEntity>,
    log: List<String>,
  ): String = buildString {
    appendLine("GratisGIS Field diagnostics")
    appendLine("Made: $now")
    appendLine()
    appendLine("App: ${info.appVersion}")
    appendLine("Form engine: ${info.engineVersion ?: "not loaded"}")
    appendLine("Android: ${info.androidRelease}")
    appendLine("Device: ${info.device}")
    appendLine("Language: ${info.locale}")
    appendLine("Portal: ${info.portalHost ?: "none"}")
    appendLine("Network: ${if (info.online) "online" else "offline"}")
    appendLine()
    appendLine("Collections on this device: $collectionCount")
    appendLine("Storage: ${StorageModel.formatBytes(storage.totalBytes, java.util.Locale.ROOT)} total")
    appendLine("  offline maps ${StorageModel.formatBytes(storage.mapsBytes, java.util.Locale.ROOT)}")
    appendLine("  data ${StorageModel.formatBytes(storage.dataBytes + storage.schemaBytes, java.util.Locale.ROOT)}")
    appendLine("  not yet sent ${StorageModel.formatBytes(storage.unsentBytes, java.util.Locale.ROOT)}")
    appendLine("  other accounts ${StorageModel.formatBytes(storage.otherBytes, java.util.Locale.ROOT)}")
    appendLine(
      storage.leftover?.let { "  leftover files (named by nothing): ${it.count}, ${StorageModel.formatBytes(it.bytes, java.util.Locale.ROOT)}" }
        ?: "  leftover files: not counted",
    )
    appendLine()
    appendLine("Queue (${queue.size} rows)")
    for ((status, rows) in queue.groupBy { it.syncStatus }.toSortedMap()) {
      appendLine("  $status: ${rows.size}")
    }
    val oldest = queue.minOfOrNull { it.queuedAt }
    if (oldest != null) appendLine("  oldest queued: $oldest")
    val codes = queue.mapNotNull { failureCode(it.failureJson) }.groupingBy { it }.eachCount().toSortedMap()
    if (codes.isNotEmpty()) {
      appendLine("  why rows were refused or failed:")
      codes.forEach { (code, n) -> appendLine("    $code: $n") }
    }
    appendLine("Files waiting to upload: ${blobs.size}")
    for ((state, rows) in blobs.groupBy { it.state }.toSortedMap()) {
      appendLine("  $state: ${rows.size}")
    }
    appendLine()
    appendLine("Recent app log (${log.size} lines)")
    log.forEach { appendLine(redact(it)) }
  }

  /** The machine code of a stored failure (`sync.conflict`), or null. */
  fun failureCode(failureJson: String?): String? {
    val obj = runCatching { Json.parseToJsonElement(failureJson ?: return null) as? JsonObject }.getOrNull() ?: return null
    return runCatching { obj["code"]?.jsonPrimitive?.content }.getOrNull()
  }

  /** A log line with anything that looks like a credential taken out. */
  fun redact(line: String): String = line
    .replace(Regex("(?i)bearer\\s+[A-Za-z0-9._~+/=-]+"), "Bearer [removed]")
    .replace(Regex("(?i)(access_token|refresh_token|id_token|code|client_secret)=[^&\\s\"]+"), "$1=[removed]")
    .replace(Regex("eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*"), "[token removed]")
    // A URL's query string can carry names, ids or search text; the path is enough to diagnose.
    .replace(Regex("(https?://[^\\s?\"]+)\\?[^\\s\"]*"), "$1?[query removed]")
    .replace(Regex("[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}"), "[email removed]")
    .replace(Regex("(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"), "[id removed]")

  /** Write [text] to a new file in [dir] and drop all but the newest [KEEP_FILES]. */
  fun write(dir: File, text: String, now: Instant): File {
    dir.mkdirs()
    val stamp = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss").withZone(ZoneOffset.UTC).format(now)
    val file = File(dir, "gratisgis-field-diagnostics-$stamp.txt")
    file.writeText(text)
    dir.listFiles { f -> f.name.startsWith("gratisgis-field-diagnostics-") }
      ?.sortedByDescending { it.name }
      ?.drop(KEEP_FILES)
      ?.forEach { it.delete() }
    return file
  }
}
