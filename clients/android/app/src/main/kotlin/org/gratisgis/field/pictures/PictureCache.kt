// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.pictures

import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.core.network.PictureAddress
import org.gratisgis.field.core.network.PictureSource
import org.gratisgis.field.feature.sync.PictureKeeper

/**
 * The bytes of the pictures a form shows, kept on the phone so they show with no connection.
 *
 * One folder per account (a hash of the portal and the user), so a picture the portal only shows one person is never
 * served to another, and signing out clears it. Each file is named by a hash of the resolved address. A picture is read
 * once and used again until it is dropped; nothing is asked again just because it is old.
 *
 * Two kinds of file. `kept/` holds the pictures a downloaded collection's forms name: a file index beside it
 * (`kept-index.json`, collection id to picture hashes) says which collections need which, and a picture goes only when
 * no entry lists it. `lazy/` holds what a form fetched the first time it showed it, dropped least recently used first
 * once the folder is over its share. A kept picture is never dropped to make room for a lazy one.
 *
 * The caps: [maxBytes] for one picture, [totalCap] for kept and lazy together, of which [keptCap] may be kept. Fetches
 * run [parallel] at a time. A picture that cannot be had (no connection, refused, too big) is not kept as a failure: the
 * next time the form shows it, it is asked for again.
 *
 * One lock covers every read, change and write of the files and the index; it is never held while a picture is fetched.
 * The index is written to a temporary file and renamed, and an entry is written before its pictures are fetched, so a
 * killed app leaves an entry with a missing file, never a file with no entry. An index that is missing (with kept files
 * present) or cannot be read is never trusted to delete anything: the kept files are moved to `lazy/` and the index
 * starts empty.
 *
 * [signedIn] reads an address under the portal's API with the signed-in client; [plain] reads any other https address
 * with a client that carries no credentials. Both return null for any failure.
 */
class PictureCache(
  private val root: File,
  private val account: () -> String?,
  private val apiBaseUrl: () -> String?,
  private val signedIn: suspend (url: String, maxBytes: Long) -> ByteArray?,
  private val plain: suspend (url: String, maxBytes: Long) -> ByteArray?,
  private val maxBytes: Long = ONE_MAX,
  private val totalCap: Long = TOTAL_CAP,
  private val keptCap: Long = totalCap * 4 / 5,
  parallel: Int = 4,
  /** All of one collection's pictures together get this long. */
  private val keepBudgetMs: Long = 60_000L,
  private val now: () -> Long = System::currentTimeMillis,
) : PictureKeeper {
  private val slots = Semaphore(parallel)
  private val lock = Mutex()

  /** Bumped by [clearAll]: a fetch that began before it must not put its picture away afterwards. */
  @Volatile private var generation = 0

  /** The picture at [address] as the bytes of an image file, or null for none (placeholder). */
  suspend fun bytes(address: String?): ByteArray? {
    val acct = account() ?: return null
    val api = apiBaseUrl() ?: return null
    return when (val source = PictureAddress.classify(address, api, maxBytes)) {
      is PictureSource.Refused -> null
      is PictureSource.Inline -> source.bytes
      is PictureSource.Portal -> shown(acct, source.url) { signedIn(source.url, maxBytes) }
      is PictureSource.Plain -> shown(acct, source.url) { plain(source.url, maxBytes) }
    }
  }

  private suspend fun shown(acct: String, url: String, fetch: suspend () -> ByteArray?): ByteArray? {
    val h = hash(url)
    readHeld(acct, h)?.let { return it }
    val began = generation
    val got = slots.withPermit { fetch() } ?: return null
    if (got.isEmpty() || got.size > maxBytes) return null
    lock.withLock {
      // Signed out (or switched account) while it was on its way: show it this once, keep nothing.
      if (generation != began || account() != acct) return got
      runCatching {
        // A picture a downloaded collection names that did not arrive then goes where it belongs, when the budget has room.
        val listed = (readIndex(acct) ?: emptyMap()).values.any { h in it }
        val toKept = listed && keptSize(acct) + got.size <= keptCap
        val target = if (toKept) keptFile(acct, h) else lazyFile(acct, h)
        store(target, got)
        if (generation != began) target.delete() else if (!toKept) evictLazy(acct)
      }
    }
    return got
  }

  private suspend fun readHeld(acct: String, h: String): ByteArray? = lock.withLock {
    runCatching {
      val file = listOf(keptFile(acct, h), lazyFile(acct, h)).firstOrNull { it.isFile } ?: return@runCatching null
      file.readBytes().also { file.setLastModified(now()) }
    }.getOrNull()
  }

  /**
   * Moves [from] over [to], replacing it. `File.renameTo` does not replace an existing file on every system (it fails on
   * Windows, where the unit tests also run), so a second write of the index or a picture was silently dropped.
   */
  private fun replace(from: File, to: File) {
    if (!moved(from, to)) from.delete()
  }

  private fun moved(from: File, to: File): Boolean = try {
    try {
      java.nio.file.Files.move(
        from.toPath(), to.toPath(),
        java.nio.file.StandardCopyOption.REPLACE_EXISTING, java.nio.file.StandardCopyOption.ATOMIC_MOVE,
      )
    } catch (_: java.nio.file.AtomicMoveNotSupportedException) {
      java.nio.file.Files.move(from.toPath(), to.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING)
    }
    true
  } catch (_: java.io.IOException) {
    false
  }

  /** Writes [bytes] to [target] by way of a temporary file, so a reader never sees half a picture. */
  private fun store(target: File, bytes: ByteArray) {
    target.parentFile?.mkdirs()
    val tmp = File(target.parentFile, target.name + ".tmp")
    tmp.writeBytes(bytes)
    replace(tmp, target)
    target.setLastModified(now())
  }

  // ---- the collections' pictures ----

  override suspend fun keep(collectionId: String, addresses: List<String>) {
    val acct = account() ?: return
    val api = apiBaseUrl() ?: return
    val began = generation
    // What to fetch: the resolved address of each picture a phone fetches (a data: picture is in the form itself).
    val wanted = LinkedHashMap<String, PictureSource>()
    for (a in addresses) {
      when (val s = PictureAddress.classify(a, api, maxBytes)) {
        is PictureSource.Portal -> wanted[hash(s.url)] = s
        is PictureSource.Plain -> wanted[hash(s.url)] = s
        else -> Unit
      }
    }
    // The entry first, so a kill leaves an entry with a missing file and never a file with no entry. A changed form
    // replaces its entry, and a kept picture no entry lists any more goes.
    lock.withLock {
      if (generation != began || account() != acct) return
      val index = trustedIndex(acct).toMutableMap()
      index[collectionId] = wanted.keys.toSet()
      writeIndex(acct, index)
      dropUnlisted(acct, index)
      for (h in wanted.keys) {
        // A lazy copy of a picture this collection needs becomes a kept one.
        val lazy = lazyFile(acct, h)
        val kept = keptFile(acct, h)
        if (lazy.isFile && !kept.isFile) {
          kept.parentFile?.mkdirs()
          if (!moved(lazy, kept)) lazy.delete()
        }
      }
    }
    // Then what is not here yet, a few at a time and within the time the whole set gets.
    val missing = lock.withLock { wanted.filter { (h, _) -> !keptFile(acct, h).isFile } }
    withTimeoutOrNull(keepBudgetMs) {
      coroutineScope {
        missing.map { (h, source) ->
          async {
            val bytes = slots.withPermit {
              when (source) {
                is PictureSource.Portal -> signedIn(source.url, maxBytes)
                is PictureSource.Plain -> plain(source.url, maxBytes)
                else -> null
              }
            }
            if (bytes != null && bytes.isNotEmpty() && bytes.size <= maxBytes) putAway(acct, collectionId, h, bytes, began)
          }
        }.awaitAll()
      }
    }
  }

  /** Puts a fetched picture in `kept/` when its collection still lists it, the device was not cleared, and the budget has room. */
  private suspend fun putAway(acct: String, collectionId: String, h: String, bytes: ByteArray, began: Int) = lock.withLock {
    runCatching {
      if (generation != began || account() != acct) return@runCatching
      // A collection removed (or whose form changed) while this was on its way must not get its picture written back.
      val index = readIndex(acct) ?: return@runCatching
      if (index[collectionId]?.contains(h) != true) return@runCatching
      if (keptSize(acct) + bytes.size > keptCap) return@runCatching
      val target = keptFile(acct, h)
      store(target, bytes)
      if (generation != began) target.delete()
    }
  }

  override suspend fun forget(collectionId: String, accountKey: String) {
    val acct = accountKey
    lock.withLock {
      runCatching {
        val index = readIndex(acct)
        if (index == null) {
          // Cannot say what is shared, so nothing is deleted: the kept files become lazy ones.
          demoteKept(acct)
          return@runCatching
        }
        if (collectionId !in index) return@runCatching
        val rest = index - collectionId
        writeIndex(acct, rest)
        dropUnlisted(acct, rest)
      }
    }
  }

  // ---- the index and the kept files (the lock is held for each of these) ----

  /** The index, or null when it is missing while kept files exist, or cannot be read. A fresh account's index is empty. */
  private fun readIndex(acct: String): Map<String, Set<String>>? {
    val file = indexFile(acct)
    if (!file.isFile) return if (keptDir(acct).listFiles().orEmpty().any { it.isFile }) null else emptyMap()
    return runCatching {
      val o = Json.parseToJsonElement(file.readText()) as JsonObject
      o.mapValues { (_, v) -> (v as JsonArray).map { (it as JsonPrimitive).contentOrNull!! }.toSet() }
    }.getOrNull()
  }

  /** The index; an unreadable one is replaced by an empty one after the kept files are made lazy, so nothing is deleted on its say-so. */
  private fun trustedIndex(acct: String): Map<String, Set<String>> {
    readIndex(acct)?.let { return it }
    demoteKept(acct)
    return emptyMap()
  }

  private fun writeIndex(acct: String, index: Map<String, Set<String>>) {
    val text = JsonObject(index.mapValues { (_, hashes) -> JsonArray(hashes.sorted().map { JsonPrimitive(it) }) }).toString()
    val file = indexFile(acct)
    file.parentFile?.mkdirs()
    val tmp = File(file.parentFile, file.name + ".tmp")
    tmp.writeText(text)
    replace(tmp, file)
  }

  /** Deletes the kept files no entry of [index] lists. */
  private fun dropUnlisted(acct: String, index: Map<String, Set<String>>) {
    val listed = index.values.flatten().toSet()
    for (f in keptDir(acct).listFiles().orEmpty()) if (f.isFile && f.name !in listed) f.delete()
  }

  /** Moves every kept file to `lazy/` and removes the index, so they are only what a form fetched. */
  private fun demoteKept(acct: String) {
    for (f in keptDir(acct).listFiles().orEmpty()) {
      if (!f.isFile) continue
      val to = lazyFile(acct, f.name)
      to.parentFile?.mkdirs()
      if (f.name.endsWith(".tmp") || !moved(f, to)) f.delete()
    }
    indexFile(acct).delete()
  }

  private fun keptSize(acct: String): Long = keptDir(acct).listFiles().orEmpty().filter { it.isFile }.sumOf { it.length() }

  /** Drops the least recently used lazy files until kept and lazy together fit the cap. */
  private fun evictLazy(acct: String) {
    val files = lazyDir(acct).listFiles { f -> f.isFile && !f.name.endsWith(".tmp") }?.sortedBy { it.lastModified() } ?: return
    var total = files.sumOf { it.length() } + keptSize(acct)
    for (f in files) {
      if (total <= totalCap) break
      total -= f.length()
      f.delete()
    }
  }

  /** Who the pictures belong to right now, or null when nobody is signed in. */
  fun currentAccount(): String? = account()

  /** Every picture of every account: sign-out and account clearing. */
  fun clearAll() {
    generation += 1
    root.deleteRecursively()
  }

  /** The folder of one account. */
  fun accountDir(acct: String): File = File(root, hash(acct).take(24))

  private fun lazyDir(acct: String) = File(accountDir(acct), "lazy")
  private fun keptDir(acct: String) = File(accountDir(acct), "kept")
  private fun lazyFile(acct: String, h: String) = File(lazyDir(acct), h)
  private fun keptFile(acct: String, h: String) = File(keptDir(acct), h)
  private fun indexFile(acct: String) = File(accountDir(acct), "kept-index.json")

  companion object {
    const val ONE_MAX = 10L * 1024 * 1024
    const val TOTAL_CAP = 100L * 1024 * 1024

    internal fun hash(s: String): String =
      MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }
  }
}
