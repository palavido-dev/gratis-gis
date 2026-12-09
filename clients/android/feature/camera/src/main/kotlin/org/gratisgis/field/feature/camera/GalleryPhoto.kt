// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import android.content.ContentResolver
import android.graphics.ImageDecoder
import android.net.Uri
import androidx.exifinterface.media.ExifInterface
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

/** The picked picture could not be read as an image (a format this phone cannot decode, or a broken file). The caller shows its own translated text. */
class UnreadablePhotoException : RuntimeException("unreadable photo")

/** Pure helpers for a picture's EXIF, kept apart from Android so they can be tested on the JVM. */
object GalleryExif {
  private val TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy:MM:dd HH:mm:ss")

  /**
   * The time a photo was taken from its EXIF text, or null when it is missing or garbled.
   * EXIF carries no zone; the camera's clock is taken as UTC, as the app's own photos write it.
   */
  fun parseTime(text: String?): Instant? {
    if (text.isNullOrBlank()) return null
    return try {
      LocalDateTime.parse(text.trim(), TIME).toInstant(ZoneOffset.UTC)
    } catch (_: Exception) {
      null
    }
  }
}

/**
 * Brings a picture the person chose from the gallery (the system photo
 * picker, so no storage permission) into the same stored form as a
 * camera photo: decoded at reduced size (a 50 MP original never loads
 * whole), turned upright by its EXIF orientation, scaled to
 * [PhotoSizing.MAX_EDGE] and written as JPEG. That also converts HEIC
 * and other formats the portal's viewers may not show. The picture's
 * own time is kept, and its position when the system picker passed it on
 * (it usually removes it); nothing is stamped on it. Mirrored
 * orientations are not flipped.
 */
class GalleryPhotoImporter(private val saver: PhotoSaver) {

  companion object {
    /** Most pictures taken from one multi-pick; a guard against a whole camera roll. */
    const val MAX_PICK = 50
  }

  suspend fun import(
    resolver: ContentResolver,
    target: PhotoTarget,
    account: AccountScope,
    uri: Uri,
    now: Instant = Instant.now(),
  ): BlobEntity = withContext(Dispatchers.IO) {
    // ImageDecoder scales while decoding (a 50 MP original is never held at full
    // size) and turns the picture upright from its own orientation, HEIC included,
    // so there is no rotated second copy and no sideways HEIC when EXIF is unreadable.
    val bitmap = try {
      ImageDecoder.decodeBitmap(ImageDecoder.createSource(resolver, uri)) { decoder, info, _ ->
        val (w, h) = PhotoSizing.fit(info.size.width, info.size.height)
        decoder.setTargetSize(w, h)
        decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
      }
    } catch (_: Exception) {
      throw UnreadablePhotoException()
    }
    var takenAt: Instant? = null
    var fix: GeoFix? = null
    runCatching {
      resolver.openInputStream(uri)?.use { input ->
        val exif = ExifInterface(input)
        takenAt = GalleryExif.parseTime(exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL))
        exif.latLong?.let { fix = GeoFix(it[0], it[1]) }
      }
    }
    saver.save(target, account, bitmap, 0, fix, now, stamp = false, takenAt = takenAt ?: now, copyToGallery = false)
  }
}
