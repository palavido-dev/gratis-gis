// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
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
  /** Where the valves live (data layer item id, layer key), so a trace can open a valve's record. Null when the copy predates it. */
  val valvesLayer: Pair<String, String>? = null,
)

/**
 * Where a load's time went, in milliseconds: the download, reading and parsing the saved copy, the engine taking in the features, and the engine
 * building the network (its last step). A load from the copy on the phone has no download.
 */
data class LoadTimings(val downloadMs: Long, val readMs: Long, val addMs: Long, val buildMs: Long)

sealed interface NetworkLoad {
  /** The network is in the engine. [fromCache] is true when it came from the copy on the phone, with no connection used. */
  data class Ready(val info: NetworkInfo, val fromCache: Boolean) : NetworkLoad

  /** Over the phone's cap: nothing was kept. */
  data class TooLarge(val limit: Int) : NetworkLoad

  /** The download stopped early and there is no copy on the phone. */
  data object Unavailable : NetworkLoad

  /** The portal says this person can no longer open the network (or it is gone). Any copy on the phone was removed. */
  data object NoAccess : NetworkLoad

  /** The sign-in expired and there is no copy on the phone to work from. A copy, when there is one, is used instead. */
  data object SignIn : NetworkLoad
}

/**
 * Puts a network into the on-phone engine, and keeps a copy of the download on disk so it works with no
 * connection afterwards. The download writes to a temporary file and replaces the copy only when the whole
 * package arrived, so a dropped connection never leaves half a network behind.
 *
 * [download] is `PortalClient.streamNetworkPackage`: it takes the network id, the ETag of the copy on the
 * phone and a line callback.
 */
class NetworkPackageLoader(
  private val dir: File,
  private val sink: NetworkSink,
  private val download: suspend (id: String, etag: String?, onLine: suspend (String) -> Unit) -> NetworkPackageResult,
  private val json: Json = Json { ignoreUnknownKeys = true },
) {
  /** One load at a time: the engine holds one network and the temporary file is shared. */
  private val lock = Mutex()

  /** What the engine holds right now: this id, this version of its copy, so the same copy is never replayed twice. */
  private class Held(val id: String, val stamp: String, val info: NetworkInfo)

  private var held: Held? = null

  /** The timings of the latest load that fed the engine; null before one. Read it after a load returns. */
  @Volatile var timings: LoadTimings? = null
    private set
  private var downloadNs = 0L
  private var readNs = 0L
  private var addNs = 0L
  private var buildNs = 0L

  private fun stampOf(file: File) = "${file.length()}-${file.lastModified()}"

  private fun dataFile(id: String) = File(dir, "network-$id.ndjson")
  private fun etagFile(id: String) = File(dir, "network-$id.etag")

  /** True when a full copy of this network is on the phone. */
  fun hasCopy(id: String): Boolean = dataFile(id).isFile

  /** Read the saved copy line by line, for drawing it. Null when there is none. */
  fun <T> readCopy(id: String, block: (Sequence<String>) -> T): T? =
    dataFile(id).takeIf { it.isFile }?.useLines(Charsets.UTF_8) { block(it) }

  /** Load from the copy on the phone only, never touching the network. Null when there is no copy. */
  suspend fun loadFromCopy(id: String): NetworkLoad.Ready? = lock.withLock { loadFromCopyLocked(id) }

  private suspend fun loadFromCopyLocked(id: String): NetworkLoad.Ready? {
    val file = dataFile(id)
    if (!file.isFile) return null
    val stamp = stampOf(file)
    held?.let { if (it.id == id && it.stamp == stamp) return NetworkLoad.Ready(it.info, fromCache = true) }
    // The engine's network is undefined from the first begin until the last finish.
    held = null
    readNs = 0L
    addNs = 0L
    buildNs = 0L
    val info = file.useLines { feed(id, it) } ?: return null
    held = Held(id, stamp, info)
    timings = LoadTimings(downloadNs / 1_000_000, readNs / 1_000_000, addNs / 1_000_000, buildNs / 1_000_000)
    downloadNs = 0L
    android.util.Log.i("NetworkLoad", "network $id: $timings")
    return NetworkLoad.Ready(info, fromCache = true)
  }

  /** Delete the copy on the phone (and its version) for a network that is gone or no longer allowed. */
  suspend fun forget(id: String) = lock.withLock { forgetLocked(id) }

  private suspend fun forgetLocked(id: String) {
    dataFile(id).delete()
    etagFile(id).delete()
    if (held?.id == id) {
      held = null
      sink.unload(id)
    }
  }

  /** The ids of the networks that have a copy on the phone. */
  fun savedIds(): List<String> =
    dir.listFiles().orEmpty().mapNotNull { f ->
      f.name.takeIf { it.startsWith("network-") && it.endsWith(".ndjson") }?.removePrefix("network-")?.removeSuffix(".ndjson")
    }

  /**
   * Download (or confirm the copy is current) and load. The download goes to a temporary file only; the engine
   * is fed from a whole copy on disk, never from a download in progress, so a failure at any point (a 503, a
   * dropped connection, an expired sign-in) leaves the engine and the copy as they were. With a copy on the
   * phone, any failure falls back to it. Cancellation is passed on after the temporary file is removed.
   */
  suspend fun refresh(id: String): NetworkLoad = lock.withLock {
    dir.mkdirs()
    val temp = File(dir, "network-$id.part")
    val copy = dataFile(id)
    val etag = if (copy.isFile) etagFile(id).takeIf { it.isFile }?.readText()?.trim()?.takeIf { it.isNotEmpty() } else null
    var sawHeader = false
    downloadNs = 0L
    val downloadStart = System.nanoTime()
    val result: NetworkPackageResult? = try {
      temp.bufferedWriter().use { out ->
        download(id, etag) { line ->
          if (!sawHeader) sawHeader = parseHeader(line) != null
          out.write(line)
          out.write("\n")
        }
      }.also { downloadNs = System.nanoTime() - downloadStart }
    } catch (e: CancellationException) {
      temp.delete()
      throw e
    } catch (e: org.gratisgis.field.core.network.PortalError.Auth) {
      temp.delete()
      // 401 is an expired sign-in: the person still has access, so the saved copy stays. Only 403 means access is gone.
      if (e.status != 401) {
        forgetLocked(id)
        return@withLock NetworkLoad.NoAccess
      }
      return@withLock loadFromCopyLocked(id) ?: NetworkLoad.SignIn
    } catch (e: org.gratisgis.field.core.network.PortalError.NotFound) {
      temp.delete()
      forgetLocked(id)
      return@withLock NetworkLoad.NoAccess
    } catch (e: Exception) {
      null
    }
    when (result) {
      is NetworkPackageResult.Done -> {
        if (!sawHeader) {
          temp.delete()
          return@withLock fallBack(id)
        }
        replace(temp, copy)
        val newEtag = result.etag
        if (newEtag != null) etagFile(id).writeText(newEtag) else etagFile(id).delete()
        loadFromCopyLocked(id)?.let { NetworkLoad.Ready(it.info, fromCache = false) } ?: NetworkLoad.Unavailable
      }
      is NetworkPackageResult.NotModified -> {
        temp.delete()
        fallBack(id)
      }
      is NetworkPackageResult.TooLarge -> {
        // The network outgrew the phone's cap: a stale copy would trace an old, different network.
        temp.delete()
        forgetLocked(id)
        sink.unload(id)
        NetworkLoad.TooLarge(result.limit)
      }
      else -> {
        temp.delete()
        fallBack(id)
      }
    }
  }

  private suspend fun fallBack(id: String): NetworkLoad =
    loadFromCopyLocked(id)?.let { NetworkLoad.Ready(it.info, fromCache = true) } ?: NetworkLoad.Unavailable

  /** Replace the copy in one step, so a crash leaves the old copy or the new one, never neither. */
  private fun replace(temp: File, copy: File) {
    java.nio.file.Files.move(
      temp.toPath(),
      copy.toPath(),
      java.nio.file.StandardCopyOption.REPLACE_EXISTING,
      java.nio.file.StandardCopyOption.ATOMIC_MOVE,
    )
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
      valvesLayer = (h["valvesLayer"] as? JsonObject)?.let { v ->
        val item = (v["itemId"] as? kotlinx.serialization.json.JsonPrimitive)?.content
        val key = (v["layerKey"] as? kotlinx.serialization.json.JsonPrimitive)?.content
        if (item != null && key != null) item to key else null
      },
    )
  }

  private fun headerConfig(line: String): JsonObject? =
    runCatching { json.parseToJsonElement(line).jsonObject["header"]?.jsonObject?.get("config")?.jsonObject }.getOrNull()

  private suspend fun feedLine(id: String, line: String) {
    val parseStart = System.nanoTime()
    val obj = runCatching { json.parseToJsonElement(line).jsonObject }.getOrNull() ?: return
    readNs += System.nanoTime() - parseStart
    val layer = (obj["layer"] as? kotlinx.serialization.json.JsonPrimitive)?.content
    val features = obj["features"] as? JsonArray
    if (layer != null && features != null) {
      val t = System.nanoTime()
      sink.add(id, layer, features)
      addNs += System.nanoTime() - t
    } else if (obj.containsKey("end")) {
      val t = System.nanoTime()
      sink.finish(id)
      buildNs += System.nanoTime() - t
    }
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

/** Adapts the on-phone engine to the loader, cutting pages into the engine's batch size. */
class EngineSink(private val engine: org.gratisgis.field.core.engine.NetworkEngine) : NetworkSink {
  override suspend fun begin(key: String, config: JsonObject) = engine.begin(key, config)

  override suspend fun add(key: String, layer: String, features: JsonArray) {
    for (batch in features.chunked(org.gratisgis.field.core.engine.NetworkEngine.BATCH_SIZE)) engine.add(key, layer, batch)
  }

  override suspend fun finish(key: String) {
    engine.finish(key)
  }

  override suspend fun unload(key: String) = engine.unload(key)
}
