// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import androidx.exifinterface.media.ExifInterface
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.BlobStore
import java.io.FileOutputStream
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.UUID

/**
 * Turns a camera frame into a stored photo: upright, at most
 * [PhotoSizing.MAX_EDGE] on its longest side, JPEG in app-private
 * storage (the gallery too when [gallery] gives a copier, see [GalleryCopy]), with the position in EXIF when there is
 * a fix, and a `blob` row so the drain can upload it later.
 */
class PhotoSaver(private val store: BlobStore, private val gallery: () -> GalleryCopy? = { null }) {

  suspend fun save(
    target: PhotoTarget,
    account: AccountScope,
    frame: Bitmap,
    rotationDegrees: Int,
    fix: GeoFix?,
    now: Instant = Instant.now(),
    /** False for a photo imported from the gallery: the stamp would claim it was taken now. */
    stamp: Boolean = target.stamp,
    /** When the picture was taken, for its EXIF time. A gallery photo has its own. */
    takenAt: Instant = now,
    /** False for a photo imported from the gallery: it is already there. */
    copyToGallery: Boolean = true,
  ): BlobEntity = withContext(Dispatchers.IO) {
    val id = UUID.randomUUID().toString()
    val upright = upright(frame, rotationDegrees)
    val finished = if (stamp) stamped(upright, PhotoStamp.lines(now, fix)) else upright
    val file = store.newFile(account, id)
    try {
      FileOutputStream(file).use { out ->
        check(finished.compress(Bitmap.CompressFormat.JPEG, PhotoSizing.JPEG_QUALITY, out)) { "JPEG encode failed" }
      }
      ExifInterface(file.absolutePath).apply {
        setAttribute(ExifInterface.TAG_DATETIME_ORIGINAL, EXIF_TIME.format(takenAt))
        if (fix != null) setLatLong(fix.latitude, fix.longitude)
        saveAttributes()
      }
    } catch (t: Throwable) {
      file.delete()
      throw t
    }
    val row = BlobEntity(
      id = id,
      collectionId = target.collectionId,
      dataLayerId = target.dataLayerId,
      layerKey = target.layerKey,
      globalId = target.globalId,
      fieldKey = target.questionKey.takeUnless { it == LAYER_ATTACHMENTS_KEY },
      fileName = "photo-${FILE_TIME.format(now)}-${id.take(4)}.jpg",
      mimeType = "image/jpeg",
      sizeBytes = file.length(),
      filePath = file.absolutePath,
      capturedAt = now.toString(),
      ownerUserId = account.userId,
      portal = account.portal,
      // Held until the form is submitted: the feature does not exist yet.
      state = BlobStates.HELD,
      retryCount = 0,
      lastAttemptAt = null,
      storageKey = null,
      storageUrl = null,
      failureJson = null,
    )
    try {
      store.insert(row)
    } catch (t: Throwable) {
      file.delete()
      throw t
    }
    // After the app's own copy is safe. The gallery copy is a courtesy: no failure of it loses or blocks the photo.
    if (copyToGallery) {
      runCatching { gallery()?.copy(file, row.fileName, takenAt.toEpochMilli()) }
    }
    row
  }

  /** The gallery copy of a saved photo, made on its own once the photo has reached the form. True only when a copy was really made. */
  suspend fun copyToGallery(row: BlobEntity): Boolean = withContext(Dispatchers.IO) {
    runCatching {
      gallery()?.copy(java.io.File(row.filePath), row.fileName, Instant.parse(row.capturedAt).toEpochMilli()) == true
    }.getOrDefault(false)
  }

  /** Rotate to upright and scale down. The source frame is left alone. */
  private fun upright(frame: Bitmap, rotationDegrees: Int): Bitmap {
    val rotated = if (rotationDegrees % 360 == 0) frame else {
      val m = Matrix().apply { postRotate(rotationDegrees.toFloat()) }
      Bitmap.createBitmap(frame, 0, 0, frame.width, frame.height, m, true)
    }
    val (w, h) = PhotoSizing.fit(rotated.width, rotated.height)
    return if (w == rotated.width && h == rotated.height) rotated else Bitmap.createScaledBitmap(rotated, w, h, true)
  }

  private fun stamped(source: Bitmap, lines: List<String>): Bitmap {
    val out = source.copy(Bitmap.Config.ARGB_8888, true)
    val canvas = Canvas(out)
    val size = out.width / 40f
    val text = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.WHITE
      textSize = size
    }
    val back = Paint().apply { color = Color.argb(160, 0, 0, 0) }
    val pad = size / 2
    val lineHeight = size * 1.25f
    val boxHeight = lineHeight * lines.size + pad * 2
    canvas.drawRect(0f, out.height - boxHeight, out.width.toFloat(), out.height.toFloat(), back)
    lines.forEachIndexed { i, line ->
      canvas.drawText(line, pad, out.height - boxHeight + pad + lineHeight * (i + 1) - size * 0.25f, text)
    }
    return out
  }

  private companion object {
    val EXIF_TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy:MM:dd HH:mm:ss").withZone(ZoneOffset.UTC)
    val FILE_TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss").withZone(ZoneOffset.UTC)
  }
}
