// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import android.content.ContentResolver
import android.content.ContentValues
import android.os.Build
import android.provider.MediaStore
import java.io.File

/**
 * A second home for a captured photo: the phone's gallery. The app keeps its own copy either way (that
 * copy is what is sent); this one is for the person, and is never read back by the app.
 */
fun interface GalleryCopy {
  /** Copy [file] into the gallery as [displayName]. True when a copy was really made. May throw; a failure is "no copy". */
  fun copy(file: File, displayName: String, takenAtMs: Long): Boolean
}

/**
 * Copies into the shared Pictures folder, in a GratisGIS album, with MediaStore. From Android 10 that needs
 * no permission; on Android 9 it would need the storage permission the app does not ask for, so there is
 * no copy there.
 */
class MediaStoreGalleryCopy(private val resolver: ContentResolver) : GalleryCopy {

  override fun copy(file: File, displayName: String, takenAtMs: Long): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false
    val values = ContentValues().apply {
      put(MediaStore.Images.Media.DISPLAY_NAME, displayName)
      put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg")
      put(MediaStore.Images.Media.RELATIVE_PATH, "${android.os.Environment.DIRECTORY_PICTURES}/$ALBUM")
      put(MediaStore.Images.Media.DATE_TAKEN, takenAtMs)
      // Hidden from other apps until the bytes are all there.
      put(MediaStore.Images.Media.IS_PENDING, 1)
    }
    val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) ?: error("The gallery refused the photo")
    try {
      resolver.openOutputStream(uri)?.use { out -> file.inputStream().use { it.copyTo(out) } } ?: error("The gallery gave no file")
      resolver.update(uri, ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }, null, null)
      return true
    } catch (t: Throwable) {
      runCatching { resolver.delete(uri, null, null) }
      throw t
    }
  }

  companion object {
    const val ALBUM = "GratisGIS"
  }
}
