// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import android.content.ContentResolver
import android.graphics.BitmapFactory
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

/** The picked picture could not be read as an image (a format this phone cannot decode, or a broken file). */
class UnreadablePhotoException : RuntimeException("This picture could not be read.")

/** Pure helpers for a picture's EXIF, kept apart from Android so they can be tested on the JVM. */
object GalleryExif {
  private val TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy:MM:dd HH:mm:ss")

  /** Clockwise degrees that make a picture with this EXIF orientation upright. Mirrored cases rotate only. */
  fun rotationDegrees(orientation: Int): Int = when (orientation) {
    ExifInterface.ORIENTATION_ROTATE_90, ExifInterface.ORIENTATION_TRANSPOSE -> 90
    ExifInterface.ORIENTATION_ROTATE_180, ExifInterface.ORIENTATION_FLIP_VERTICAL -> 180
    ExifInterface.ORIENTATION_ROTATE_270, ExifInterface.ORIENTATION_TRANSVERSE -> 270
    else -> 0
  }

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
 * own time and position are kept; nothing is stamped on it.
 */
class GalleryPhotoImporter(private val saver: PhotoSaver) {

  suspend fun import(
    resolver: ContentResolver,
    target: PhotoTarget,
    account: AccountScope,
    uri: Uri,
    now: Instant = Instant.now(),
  ): BlobEntity = withContext(Dispatchers.IO) {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) throw UnreadablePhotoException()
    val decode = BitmapFactory.Options().apply {
      inSampleSize = PhotoSizing.sampleSize(bounds.outWidth, bounds.outHeight, PhotoSizing.MAX_EDGE)
    }
    val bitmap = resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, decode) }
      ?: throw UnreadablePhotoException()
    var rotation = 0
    var takenAt: Instant? = null
    var fix: GeoFix? = null
    runCatching {
      resolver.openInputStream(uri)?.use { input ->
        val exif = ExifInterface(input)
        rotation = GalleryExif.rotationDegrees(
          exif.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL),
        )
        takenAt = GalleryExif.parseTime(exif.getAttribute(ExifInterface.TAG_DATETIME_ORIGINAL))
        exif.latLong?.let { fix = GeoFix(it[0], it[1]) }
      }
    }
    saver.save(target, account, bitmap, rotation, fix, now, stamp = false, takenAt = takenAt ?: now)
  }
}
