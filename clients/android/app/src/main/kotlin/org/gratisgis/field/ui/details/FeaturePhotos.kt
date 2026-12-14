// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.AttachmentDeleteEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.LayerEntity
import java.io.ByteArrayInputStream
import java.io.File
import java.security.MessageDigest

/** Where a photo's bytes come from. */
sealed interface PhotoSource {
  /** A file on this phone: a photo captured here and not sent yet, or kept by an unfinished upload. */
  data class Local(val path: String) : PhotoSource

  /** A portal address (the sign-in token goes with the request). */
  data class Remote(val url: String) : PhotoSource
}

/** One picture of a feature, for the thumbnail strip and the larger view. */
data class FeaturePhoto(
  val id: String,
  val name: String,
  val source: PhotoSource,
  /** The portal's attachment id, for a layer attachment: deleting it goes through the queue to the portal. */
  val attachmentId: String? = null,
  /** The file row, for a layer attachment still on this phone, not sent: deleting it just removes the file. */
  val blobId: String? = null,
) {
  /** A form photo answer is neither: it goes by editing the record. */
  val deletable: Boolean get() = attachmentId != null || blobId != null
}

/** A photo answer as the portal stores it in the record: `{name, mimeType, sizeBytes, url, key}`. */
data class PhotoDescriptor(val name: String, val url: String, val mimeType: String, val key: String = "")

/**
 * Finding a feature's pictures. Form photo questions leave descriptors in the record's properties (they are
 * not `feature_attachment` rows); a layer's attachments are rows on the portal; a photo captured on this
 * phone and not yet sent is a file named by a `blob` row.
 */
object FeaturePhotos {

  /**
   * The picture descriptors anywhere in [properties]: objects that carry a `url` and an image type, in lists
   * at the top or nested inside repeat answers (a list of objects whose fields hold the photo lists).
   */
  fun descriptors(properties: JsonObject): List<PhotoDescriptor> {
    val out = mutableListOf<PhotoDescriptor>()
    fun walk(value: JsonElement, depth: Int) {
      if (depth > 6) return
      when (value) {
        is JsonArray -> value.forEach { walk(it, depth + 1) }
        is JsonObject -> {
          val url = (value["url"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
          if (url != null) {
            val name = (value["name"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val mime = (value["mimeType"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            val key = (value["key"] as? JsonPrimitive)?.contentOrNull.orEmpty()
            if (isImage(mime, name)) out += PhotoDescriptor(name, url, mime, key)
          } else {
            value.values.forEach { walk(it, depth + 1) }
          }
        }
        else -> Unit
      }
    }
    properties.values.forEach { if (it is JsonArray || it is JsonObject) walk(it, 0) }
    return out
  }

  /**
   * What names one stored object whatever address it is reached by: the last piece of its key or URL
   * (`.../feature-attachment/<id>.jpg?x` gives `<id>.jpg`). A form photo is in the record and, for a web form,
   * also an attachment row; both give the same piece.
   */
  fun storageTail(keyOrUrl: String): String = keyOrUrl.substringBefore('?').trimEnd('/').substringAfterLast('/')

  /** An image by its type, or by its file extension when the type is missing. */
  fun isImage(mime: String, name: String): Boolean {
    if (mime.isNotBlank()) return mime.lowercase().startsWith("image/")
    return name.substringAfterLast('.', "").lowercase() in setOf("jpg", "jpeg", "png", "webp", "gif", "heic", "heif", "avif")
  }

  /**
   * Queue the delete of a layer attachment: the photo is hidden at once, the drain sends the call when
   * the phone is online, and a repeat of the same delete changes nothing.
   */
  suspend fun queueDelete(app: FieldApplication, ref: FeatureRef, account: AccountScope, photo: FeaturePhoto, mimeType: String = "image/jpeg") {
    queueDelete(app, ref, account, photo.attachmentId ?: return, photo.name, mimeType)
  }

  suspend fun queueDelete(app: FieldApplication, ref: FeatureRef, account: AccountScope, attachmentId: String, name: String, mimeType: String = "image/jpeg") {
    withContext(Dispatchers.IO) {
      app.db.attachmentDeletes().upsert(
        AttachmentDeleteEntity(
          id = attachmentId,
          collectionId = ref.collectionId,
          dataLayerId = ref.dataLayerId,
          layerKey = ref.layerKey,
          globalId = ref.globalId,
          fileName = name,
          mimeType = mimeType,
          queuedAt = java.time.Instant.now().toString(),
          ownerUserId = account.userId,
          portal = account.portal,
          state = BlobStates.PENDING,
          retryCount = 0,
          lastAttemptAt = null,
          failureJson = null,
        ),
      )
    }
  }

  /** Remove a layer attachment that is still only on this phone. False when a drain started sending it first: it stays. */
  suspend fun deleteLocal(app: FieldApplication, photo: FeaturePhoto): Boolean {
    val id = photo.blobId ?: return true
    return withContext(Dispatchers.IO) { app.blobStore.deleteUnlessSending(id) }
  }

  /**
   * The deletes the portal refused for this feature (the own-edit window closed, no edit rights, a photo that is
   * an answer on the form). They are taken off the queue, so the photo shows again, and their reasons returned
   * so the person is told why.
   */
  suspend fun takeRefusedDeletes(app: FieldApplication, ref: FeatureRef, account: AccountScope): List<String> =
    withContext(Dispatchers.IO) {
      val refused = app.db.attachmentDeletes().forFeature(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
        .filter { account.ownsAttachmentDelete(it) && it.state == BlobStates.REJECTED }
      refused.forEach { app.db.attachmentDeletes().delete(it.id) }
      refused.map { serverMessage(it.failureJson).orEmpty().ifBlank { it.fileName } }
    }

  private fun serverMessage(failureJson: String?): String? = runCatching {
    val params = (kotlinx.serialization.json.Json.parseToJsonElement(failureJson ?: return null) as? JsonObject)?.get("params") as? JsonObject
    (params?.get("serverMessage") as? JsonPrimitive)?.contentOrNull
  }.getOrNull()

  /**
   * Everything to show for the feature. Order: files on this phone, then form photos, then layer attachments;
   * a form photo whose file is still here is shown once, from the file. Layer attachments are read from the
   * portal only while the layer has attachments switched on, the feature is on the portal, and the phone is
   * online; with no answer the strip simply has fewer pictures.
   */
  suspend fun find(app: FieldApplication, ref: FeatureRef, layer: LayerEntity, properties: JsonObject, account: AccountScope, onPortal: Boolean): List<FeaturePhoto> =
    withContext(Dispatchers.IO) {
      val out = mutableListOf<FeaturePhoto>()
      val local = app.db.blobs().forFeature(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
        .filter { account.ownsBlob(it) && isImage(it.mimeType, it.fileName) && File(it.filePath).isFile }
        // Layer attachments are hidden with the layer switch; form photos (a question with a key) are not.
        .filter { layer.attachmentsEnabled || it.fieldKey != null }
      // A layer attachment not sent yet can be deleted by dropping its file; a form's photo goes with its form, and one being sent is left alone.
      local.forEach {
        val loose = it.fieldKey == null && it.state != BlobStates.UPLOADING
        out += FeaturePhoto("blob:${it.id}", it.fileName, PhotoSource.Local(it.filePath), blobId = if (loose) it.id else null)
      }
      val localNames = local.map { it.fileName }.toSet()
      val seen = mutableSetOf<String>()
      descriptors(properties).filter { it.name !in localNames }.forEachIndexed { i, d ->
        if (seen.add(storageTail(d.key.ifBlank { d.url }))) out += FeaturePhoto("form:$i:${d.url}", d.name, PhotoSource.Remote(d.url))
      }
      // Deleted here and not yet taken by the portal: gone from the strip already.
      val deleted = app.db.attachmentDeletes().forFeature(ref.collectionId, ref.dataLayerId, ref.layerKey, ref.globalId)
        .filter { account.ownsAttachmentDelete(it) }.map { it.id }.toSet()
      val client = app.portal
      if (layer.attachmentsEnabled && onPortal && client != null && app.connectivity.online.value) {
        try {
          client.listAttachments(ref.dataLayerId, ref.layerKey, ref.globalId)
            .filter { isImage(it.mime, it.fileName) && it.id !in deleted }
            .forEach { a ->
              val url = a.storageUrl ?: return@forEach
              // A web-form record holds its photos in the record and as attachments: show each once.
              if (!seen.add(storageTail(url))) return@forEach
              out += FeaturePhoto("att:${a.id}", a.fileName, PhotoSource.Remote(url), attachmentId = a.id)
            }
        } catch (e: kotlinx.coroutines.CancellationException) {
          throw e
        } catch (e: Throwable) {
          // Best effort: the details are useful without the pictures.
        }
      }
      out
    }
}

/** Reading a photo into a bitmap, from the file or from the portal (kept in the cache folder after the first read). */
object PhotoBitmaps {

  /** Edge, in pixels, of the longest side for a thumbnail and for the larger view. */
  const val THUMB_EDGE = 320
  const val LARGE_EDGE = 2048

  /** Null when the picture is not available (offline and never opened, refused, or not an image). */
  suspend fun load(app: FieldApplication, photo: FeaturePhoto, maxEdge: Int): Bitmap? = withContext(Dispatchers.IO) {
    try {
      val bytes = when (val s = photo.source) {
        is PhotoSource.Local -> File(s.path).takeIf { it.isFile }?.readBytes()
        is PhotoSource.Remote -> remoteBytes(app, s.url)
      } ?: return@withContext null
      decode(bytes, maxEdge).also { bitmap ->
        // A 200 answer that was not a picture (a proxy's error page) must not stay cached: the next open asks again.
        if (bitmap == null && photo.source is PhotoSource.Remote) File(File(app.cacheDir, "feature-photos"), sha256((photo.source as PhotoSource.Remote).url)).delete()
      }
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (e: Throwable) {
      null
    }
  }

  private suspend fun remoteBytes(app: FieldApplication, url: String): ByteArray? {
    val dir = File(app.cacheDir, "feature-photos").apply { mkdirs() }
    val file = File(dir, sha256(url))
    if (file.isFile && file.length() > 0) return file.readBytes()
    val client = app.portal ?: return null
    val bytes = client.getBytes(url)
    // Written to a temporary name first, so a half-written file is never read back as a picture.
    val tmp = File(dir, file.name + ".part")
    tmp.writeBytes(bytes)
    if (!tmp.renameTo(file)) tmp.delete()
    return bytes
  }

  /**
   * Decode [bytes] to about [maxEdge] on the long side, upright. The decoder only shrinks by powers of two, so
   * the result is at most 1.5 times [maxEdge] and a 12 MP photo is never decoded at full size.
   */
  fun decode(bytes: ByteArray, maxEdge: Int): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    val opts = BitmapFactory.Options().apply { inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight, maxEdge) }
    val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts) ?: return null
    val orientation = runCatching {
      ExifInterface(ByteArrayInputStream(bytes)).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
    }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)
    val (degrees, mirror) = orientationTransform(orientation)
    if (degrees == 0 && !mirror) return bitmap
    val m = Matrix().apply {
      if (mirror) postScale(-1f, 1f)
      postRotate(degrees.toFloat())
    }
    return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, m, true)
  }

  /** The turn (clockwise degrees) and whether to mirror first, for an EXIF orientation value. */
  fun orientationTransform(orientation: Int): Pair<Int, Boolean> = when (orientation) {
    2 -> 0 to true
    3 -> 180 to false
    4 -> 180 to true
    5 -> 270 to true
    6 -> 90 to false
    7 -> 90 to true
    8 -> 270 to false
    else -> 0 to false
  }

  /** The smallest power-of-two shrink that brings the long side to at most 1.5 times [maxEdge]. */
  fun sampleSize(width: Int, height: Int, maxEdge: Int): Int {
    var sample = 1
    val longest = maxOf(width, height)
    while (longest / sample > maxEdge * 3 / 2) sample *= 2
    return sample
  }

  /** Forget every picture kept from the portal (sign-out: private photos do not outlive the session). */
  fun clearCache(app: FieldApplication) {
    File(app.cacheDir, "feature-photos").deleteRecursively()
  }

  private fun sha256(text: String): String =
    MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }
}
