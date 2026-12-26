// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.pictures

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.LruCache
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * The pictures of image questions as bitmaps: the bytes come from [PictureCache] (kept on the phone, per account), and
 * are read at the size the screen needs, so a huge picture cannot fill memory. A few decoded pictures are kept in
 * memory so scrolling a form does not decode them again; that copy is dropped on sign-out.
 */
class FormPictures(private val cache: PictureCache) {
  private val memory = object : LruCache<String, Bitmap>(MEMORY_KB) {
    override fun sizeOf(key: String, value: Bitmap): Int = value.byteCount / 1024
  }

  /** The picture at [address], no wider than [maxEdge] pixels on its long side, or null when there is none to show. */
  suspend fun bitmap(address: String?, maxEdge: Int): Bitmap? {
    val acct = cache.currentAccount() ?: return null
    val key = "$acct|$maxEdge|$address"
    memory.get(key)?.let { return it }
    return withContext(Dispatchers.IO) {
      val bytes = cache.bytes(address) ?: return@withContext null
      decode(bytes, maxEdge)?.also { memory.put(key, it) }
    }
  }

  fun clearAll() {
    memory.evictAll()
    cache.clearAll()
  }

  companion object {
    private const val MEMORY_KB = 24 * 1024

    /** More pixels than this is refused before it is decoded (a decompression bomb). */
    const val MAX_PIXELS = 40_000_000L

    /** The sample size that keeps the long side at [maxEdge] or more, a power of two. */
    internal fun sampleSize(width: Int, height: Int, maxEdge: Int): Int {
      var sample = 1
      val long = maxOf(width, height)
      while (long / (sample * 2) >= maxEdge) sample *= 2
      return sample
    }

    /** [bytes] as a bitmap no larger than needed for [maxEdge], or null when they are not a picture this phone can read. */
    fun decode(bytes: ByteArray, maxEdge: Int): Bitmap? {
      val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
      val w = bounds.outWidth
      val h = bounds.outHeight
      if (w <= 0 || h <= 0 || w.toLong() * h > MAX_PIXELS) return null
      val options = BitmapFactory.Options().apply { inSampleSize = sampleSize(w, h, maxEdge) }
      return runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) }.getOrNull()
    }
  }
}
