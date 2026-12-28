// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.engine.NetworkEngine
import org.gratisgis.field.core.engine.loadFromAssets
import java.io.File
import java.io.IOException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put

/**
 * The phone's utility networks: one on-phone engine and one loader per signed-in account, created when first
 * needed (most people never open a network, so nothing starts until they do). Copies on disk are kept per
 * account, so a second person signing in on the same phone never sees the first one's networks.
 */
class NetworkHost(private val app: FieldApplication) {

  private class Holder(val key: String, val engine: NetworkEngine, val loader: NetworkPackageLoader)

  private val lock = Mutex()

  private companion object {
    const val LIST_TTL_MS = 60_000L
  }
  private var holder: Holder? = null

  private fun keyFor(userId: String, portal: String): String =
    (userId + "-" + portal).replace(Regex("[^A-Za-z0-9]"), "_").takeLast(120)

  /** The loader for the signed-in account. Switching accounts closes the previous engine. */
  suspend fun loader(): NetworkPackageLoader = lock.withLock {
    val scope = app.accountScope() ?: throw IOException("Not signed in")
    val key = keyFor(scope.userId, scope.portal)
    holder?.takeIf { it.key == key }?.let { return@withLock it.loader }
    holder?.engine?.close()
    val engine = NetworkEngine.loadFromAssets(app)
    val loader = NetworkPackageLoader(
      dir = File(app.filesDir, "networks/$key"),
      sink = EngineSink(engine),
      download = { id, etag, onLine ->
        val client = app.portal ?: throw IOException("Not signed in")
        client.streamNetworkPackage(id, NetworkEngine.MAX_FEATURES, etag, onLine)
      },
    )
    holder = Holder(key, engine, loader)
    loader
  }

  /** The on-phone engine, for tracing once a network is loaded. Null before the first [loader] call. */
  fun engine(): NetworkEngine? = holder?.engine

  /** The ids of the networks with a copy on the phone for the signed-in account, without starting the engine. */
  private fun savedIds(): List<String> {
    val scope = app.accountScope() ?: return emptyList()
    return File(app.filesDir, "networks/${keyFor(scope.userId, scope.portal)}").listFiles().orEmpty().mapNotNull { f ->
      f.name.takeIf { it.startsWith("network-") && it.endsWith(".ndjson") }?.removePrefix("network-")?.removeSuffix(".ndjson")
    }
  }

  /**
   * Delete the saved copies of networks that no collection links to any more, so a network nobody can reach does not
   * keep tens of megabytes on the phone. Pass every network id the person's collections link to.
   */
  suspend fun keepOnly(linked: Set<String>) {
    val stale = savedIds().filter { it !in linked }.filter { portalSaysGone(it) }
    // Only start the engine when there is something to delete.
    if (stale.isNotEmpty()) loader().let { l -> stale.forEach { l.forget(it) } }
  }

  /**
   * Asked of the portal for that one network before its saved copy goes: only a 404 or 403 says it is gone. Nothing
   * said (no connection, a 401, a timeout, any other answer) keeps the copy, so a list that was wrong never deletes one.
   */
  private suspend fun portalSaysGone(id: String): Boolean = app.portal?.itemIsGone(id) == true

  /** A network saved on the phone: its id, the name the portal last gave it (the id when none was kept), and the file's size. */
  data class SavedCopy(val id: String, val title: String, val bytes: Long)

  /** Every network saved for the signed-in account, largest first, without starting the engine. */
  fun savedCopies(): List<SavedCopy> {
    val scope = app.accountScope() ?: return emptyList()
    val dir = File(app.filesDir, "networks/${keyFor(scope.userId, scope.portal)}")
    val titles = runCatching {
      File(dir, "list.json").takeIf { it.isFile }?.readText()?.let { Json.parseToJsonElement(it).jsonArray }
        ?.associate { it.jsonObject["id"]!!.jsonPrimitive.content to it.jsonObject["title"]!!.jsonPrimitive.content }
    }.getOrNull().orEmpty()
    return savedIds().map { id -> SavedCopy(id, titles[id] ?: id, File(dir, "network-$id.ndjson").length()) }.sortedByDescending { it.bytes }
  }

  /** Delete one saved copy by hand (the person asked). Nothing else is touched. */
  suspend fun removeCopy(id: String) {
    loader().forget(id)
  }

  /**
   * Delete every saved copy this account has (the organization's clear of a removed account). Takes the lock, so a
   * network being opened for the same account is not written back after the clear.
   */
  suspend fun removeAllFor(userId: String, portal: String) = lock.withLock {
    val key = keyFor(userId, portal)
    if (holder?.key == key) {
      holder?.engine?.close()
      holder = null
    }
    File(app.filesDir, "networks/$key").deleteRecursively()
  }

  /** Whether a whole copy of this network is on the phone, without starting the engine. */
  fun hasCopy(id: String): Boolean {
    val scope = app.accountScope() ?: return false
    return File(app.filesDir, "networks/${keyFor(scope.userId, scope.portal)}/network-$id.ndjson").isFile
  }

  /** A network the person can open: its id and name. */
  data class Entry(val id: String, val title: String)

  /** The networks list, and whether it came from the phone's own record because the portal could not be reached. */
  data class Listing(val entries: List<Entry>, val fromPhone: Boolean)

  private fun listFile(): File? {
    val scope = app.accountScope() ?: return null
    return File(app.filesDir, "networks/${keyFor(scope.userId, scope.portal)}/list.json")
  }

  /**
   * The networks this person can open. The portal's answer is kept on the phone so the list still shows with no
   * connection, limited to networks whose copy is on the phone (the others could not be opened anyway).
   */
  suspend fun list(fresh: Boolean = false): Listing {
    val scopeKey = app.accountScope()?.let { keyFor(it.userId, it.portal) }
    if (!fresh) lastListing?.let { (key, at, listing) -> if (key == scopeKey && System.currentTimeMillis() - at < LIST_TTL_MS) return listing }
    return listUncached().also { if (scopeKey != null && !it.fromPhone) lastListing = Triple(scopeKey, System.currentTimeMillis(), it) }
  }

  @Volatile
  private var lastListing: Triple<String, Long, Listing>? = null

  private suspend fun listUncached(): Listing {
    val file = listFile()
    val answer = runCatching { app.portal?.listNetworksPaged() }.getOrNull()
    val online = answer?.items?.map { Entry(it.id, it.title) }
    if (online != null) {
      // A network that is gone from the portal's list is gone for this person: its saved copy goes too.
      runCatching {
        // A list that may be missing networks must not sweep: only a list known to be whole does.
        if (answer?.complete != true) return@runCatching
        val ids = online.map { it.id }.toSet()
        val stale = savedIds().filter { it !in ids }.filter { portalSaysGone(it) }
        // Only start the engine when there is something to delete.
        if (stale.isNotEmpty()) loader().let { l -> stale.forEach { l.forget(it) } }
      }
      if (file != null) {
        runCatching {
          file.parentFile?.mkdirs()
          file.writeText(
            buildJsonArray {
              for (e in online) add(buildJsonObject { put("id", e.id); put("title", e.title) })
            }.toString(),
          )
        }
      }
      return Listing(online, fromPhone = false)
    }
    val saved = runCatching {
      Json.parseToJsonElement(file?.readText().orEmpty()).jsonArray.mapNotNull {
        val o = it as? JsonObject ?: return@mapNotNull null
        val id = (o["id"] as? JsonPrimitive)?.content ?: return@mapNotNull null
        Entry(id, (o["title"] as? JsonPrimitive)?.content ?: id)
      }
    }.getOrDefault(emptyList())
    return Listing(saved.filter { hasCopy(it.id) }, fromPhone = true)
  }
}
