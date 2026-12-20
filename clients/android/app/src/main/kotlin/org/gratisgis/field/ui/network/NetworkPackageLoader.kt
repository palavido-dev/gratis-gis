// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.core.network.NetworkPackageResult
import java.io.File

/** What the loader needs from the on-phone engine. [org.gratisgis.field.core.engine.NetworkEngine] provides it. */
interface NetworkSink {
  suspend fun begin(key: String, config: JsonObject)
  suspend fun add(key: String, layer: String, features: JsonArray)
  suspend fun finish(key: String)
  suspend fun unload(key: String)
}

/** The network's settings the screen needs, from the first line of a package. */
data class NetworkInfo(
  val kind: String,
  val pipeLabelField: String?,
  val valveLabelField: String?,
  val dismissed: List<String>,
)

sealed interface NetworkLoad {
  /** The network is in the engine. [fromCache] is true when it came from the copy on the phone, with no connection used. */
  data class Ready(val info: NetworkInfo, val fromCache: Boolean) : NetworkLoad

  /** Over the phone's cap: nothing was kept. */
  data class TooLarge(val limit: Int) : NetworkLoad

  /** The download stopped early and there is no copy on the phone. */
  data object Unavailable : NetworkLoad
}

/**
 * Puts a network into the on-phone engine, and keeps a copy of the download on disk so it works with no
 * connection afterwards. The download writes to a temporary file and replaces the copy only when the whole
 * package arrived, so a dropped connection never leaves half a network behind.
 *
 * [download] is `PortalClient.streamNetworkPackage` with the network id filled in: it takes the ETag of the copy
 * on the phone and a line callback.
 */
class NetworkPackageLoader(
  private val dir: File,
  private val sink: NetworkSink,
  private val download: suspend (etag: String?, onLine: suspend (String) -> Unit) -> NetworkPackageResult,
  private val json: Json = Json { ignoreUnknownKeys = true },
) {
  private fun dataFile(id: String) = File(dir, "network-$id.ndjson")
  private fun etagFile(id: String) = File(dir, "network-$id.etag")

  /** True when a full copy of this network is on the phone. */
  fun hasCopy(id: String): Boolean = dataFile(id).isFile

  /** Load from the copy on the phone only, never touching the network. Null when there is no copy. */
  suspend fun loadFromCopy(id: String): NetworkLoad.Ready? {
    val file = dataFile(id)
    if (!file.isFile) return null
    val info = file.useLines { feed(id, it) } ?: return null
    return NetworkLoad.Ready(info, fromCache = true)
  }

  /**
   * Download (or confirm the copy is current) and load. With no connection or a failed download, falls back to
   * the copy on the phone when there is one.
   */
  suspend fun refresh(id: String): NetworkLoad {
    dir.mkdirs()
    val temp = File(dir, "network-$id.part")
    val copy = dataFile(id)
    val etag = if (copy.isFile) etagFile(id).takeIf { it.isFile }?.readText()?.trim()?.takeIf { it.isNotEmpty() } else null
    var info: NetworkInfo? = null
    var started = false
    val result = try {
      temp.bufferedWriter().use { out ->
        download(etag) { line ->
          out.write(line)
          out.write("\n")
          if (!started) {
            info = parseHeader(line)
            val cfg = headerConfig(line)
            if (info != null && cfg != null) {
              sink.begin(id, cfg)
              started = true
            }
          } else {
            feedLine(id, line)
          }
        }
      }
    } catch (e: java.io.IOException) {
      null
    }
    return when (result) {
      is NetworkPackageResult.NotModified -> {
        temp.delete()
        loadFromCopy(id)?.let { NetworkLoad.Ready(it.info, fromCache = true) } ?: NetworkLoad.Unavailable
      }
      is NetworkPackageResult.Done -> {
        copy.delete()
        temp.renameTo(copy)
        if (result.etag != null) etagFile(id).writeText(result.etag) else etagFile(id).delete()
        info?.let { NetworkLoad.Ready(it, fromCache = false) } ?: NetworkLoad.Unavailable
      }
      is NetworkPackageResult.TooLarge -> {
        temp.delete()
        sink.unload(id)
        NetworkLoad.TooLarge(result.limit)
      }
      else -> {
        temp.delete()
        // The download did not finish. Go back to the copy on the phone, which the half-loaded engine state replaced.
        loadFromCopy(id)?.let { NetworkLoad.Ready(it.info, fromCache = true) } ?: run {
          sink.unload(id)
          NetworkLoad.Unavailable
        }
      }
    }
  }

  private fun parseHeader(line: String): NetworkInfo? {
    val h = runCatching { json.parseToJsonElement(line).jsonObject["header"]?.jsonObject }.getOrNull() ?: return null
    val config = h["config"]?.jsonObject ?: return null
    val labels = h["labelFields"] as? JsonObject
    return NetworkInfo(
      kind = (config["kind"] as? kotlinx.serialization.json.JsonPrimitive)?.content ?: return null,
      pipeLabelField = (labels?.get("pipes") as? kotlinx.serialization.json.JsonPrimitive)?.content,
      valveLabelField = (labels?.get("valves") as? kotlinx.serialization.json.JsonPrimitive)?.content,
      dismissed = (h["dismissed"] as? JsonArray).orEmpty().mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content },
    )
  }

  private fun headerConfig(line: String): JsonObject? =
    runCatching { json.parseToJsonElement(line).jsonObject["header"]?.jsonObject?.get("config")?.jsonObject }.getOrNull()

  private suspend fun feedLine(id: String, line: String) {
    val obj = runCatching { json.parseToJsonElement(line).jsonObject }.getOrNull() ?: return
    val layer = (obj["layer"] as? kotlinx.serialization.json.JsonPrimitive)?.content
    val features = obj["features"] as? JsonArray
    if (layer != null && features != null) sink.add(id, layer, features)
    else if (obj.containsKey("end")) sink.finish(id)
  }

  /** Replay a stored package into the engine. Null if it was not a whole package. */
  private suspend fun feed(id: String, lines: Sequence<String>): NetworkInfo? {
    var info: NetworkInfo? = null
    var first = true
    var finished = false
    for (line in lines) {
      if (line.isEmpty()) continue
      if (first) {
        first = false
        info = parseHeader(line) ?: return null
        sink.begin(id, headerConfig(line) ?: return null)
      } else {
        if (line.startsWith("{\"end\"")) finished = true
        feedLine(id, line)
      }
    }
    return if (finished) info else null
  }
}
