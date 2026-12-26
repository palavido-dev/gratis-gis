// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.pictures

import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import org.gratisgis.field.core.network.PictureAddress
import org.gratisgis.field.core.network.PictureSource

/**
 * The bytes of the pictures a form shows, kept on the phone so they show with no connection.
 *
 * One folder per account (a hash of the portal and the user), so a picture the portal only shows one person is never
 * served to another, and signing out clears only its own. Each file is named by a hash of the resolved address.
 * A picture is read once and used again until it is dropped; nothing is asked again just because it is old.
 *
 * The caps: [maxBytes] for one picture, [totalCap] for an account. Past the total cap the picture used longest ago goes
 * first. Fetches run [parallel] at a time. A picture that cannot be had (no connection, refused, too big) is not kept
 * as a failure: the next time the form shows it, it is asked for again.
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
  parallel: Int = 4,
  private val now: () -> Long = System::currentTimeMillis,
) {
  private val slots = Semaphore(parallel)
  private val disk = Mutex()

  /** Bumped by [clearAll]: a fetch that began before it must not put its picture away afterwards. */
  @Volatile private var generation = 0

  /** The picture at [address] as the bytes of an image file, or null for none (placeholder). */
  suspend fun bytes(address: String?): ByteArray? {
    val acct = account() ?: return null
    val api = apiBaseUrl() ?: return null
    return when (val source = PictureAddress.classify(address, api, maxBytes)) {
      is PictureSource.Refused -> null
      is PictureSource.Inline -> source.bytes
      is PictureSource.Portal -> cached(acct, source.url) { signedIn(source.url, maxBytes) }
      is PictureSource.Plain -> cached(acct, source.url) { plain(source.url, maxBytes) }
    }
  }

  private suspend fun cached(acct: String, url: String, fetch: suspend () -> ByteArray?): ByteArray? {
    val file = fileFor(acct, url)
    readIfHere(file)?.let { return it }
    val began = generation
    val got = slots.withPermit { fetch() } ?: return null
    if (got.isEmpty() || got.size > maxBytes) return null
    disk.withLock {
      // Signed out (or switched account) while it was on its way: show it this once, keep nothing.
      if (generation != began || account() != acct) return got
      runCatching {
        file.parentFile?.mkdirs()
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeBytes(got)
        if (!tmp.renameTo(file)) tmp.delete()
        file.setLastModified(now())
        evict(file.parentFile!!)
      }
    }
    return got
  }

  private suspend fun readIfHere(file: File): ByteArray? = disk.withLock {
    runCatching {
      if (!file.isFile) null else file.readBytes().also { file.setLastModified(now()) }
    }.getOrNull()
  }

  /** Drops the least recently used files of [dir] until the folder fits the cap. Called with the disk lock held. */
  private fun evict(dir: File) {
    val files = dir.listFiles { f -> f.isFile && !f.name.endsWith(".tmp") }?.sortedBy { it.lastModified() } ?: return
    var total = files.sumOf { it.length() }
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

  private fun fileFor(acct: String, url: String): File = File(File(accountDir(acct), "lazy"), hash(url))

  companion object {
    const val ONE_MAX = 10L * 1024 * 1024
    const val TOTAL_CAP = 100L * 1024 * 1024

    internal fun hash(s: String): String =
      MessageDigest.getInstance("SHA-256").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }
  }
}
