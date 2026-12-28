// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import android.media.MediaMetadataRetriever
import org.gratisgis.field.core.database.BlobEntity

/**
 * What a video's answer says beyond a file's name, type and size: its length in whole seconds (`durationSec`, as the
 * web writes it), so the portal shows how long a clip from a phone is. Read from the stored file when the answer is
 * built; a file that cannot be read says nothing rather than a wrong number.
 */
internal object VideoAnswer {
  /** Whole seconds for [millis], rounded to the nearest, at least 1 for any clip with content; null when unknown. */
  fun seconds(millis: Long?): Int? = millis?.takeIf { it > 0 }?.let { ((it + 500) / 1000).toInt().coerceAtLeast(1) }

  fun durationSec(b: BlobEntity): Int? {
    if (!b.mimeType.startsWith("video/")) return null
    return seconds(readMillis(b.filePath))
  }

  private fun readMillis(path: String): Long? {
    val r = try { MediaMetadataRetriever() } catch (t: Throwable) { return null }
    return try {
      r.setDataSource(path)
      r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
    } catch (t: Throwable) {
      null
    } finally {
      try { r.release() } catch (t: Throwable) {}
    }
  }
}
