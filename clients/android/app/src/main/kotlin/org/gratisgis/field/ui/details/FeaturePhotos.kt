// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.LayerEntity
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
data class FeaturePhoto(val id: String, val name: String, val source: PhotoSource)

/** A photo answer as the portal stores it in the record: `{name, mimeType, sizeBytes, url, key}`. */
data class PhotoDescriptor(val name: String, val url: String, val mimeType: String)

/**
 * Finding a feature's pictures. Form photo questions leave descriptors in the record's properties (they are
 * not `feature_attachment` rows); a layer's attachments are rows on the portal; a photo captured on this
 * phone and not yet sent is a file named by a `blob` row.
 */
object FeaturePhotos {

  /** The picture descriptors anywhere in [properties]: lists of objects that carry a `url` and an image type. */
  fun descriptors(properties: JsonObject): List<PhotoDescriptor> =
    properties.values.flatMap { value ->
      (value as? JsonArray).orEmpty().mapNotNull { item ->
        val o = item as? JsonObject ?: return@mapNotNull null
        val url = (o["url"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
        val name = (o["name"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        val mime = (o["mimeType"] as? JsonPrimitive)?.contentOrNull.orEmpty()
        if (!isImage(mime, name)) null else PhotoDescriptor(name, url, mime)
      }
    }

  /** An image by its type, or by its file extension when the type is missing. */
  fun isImage(mime: String, name: String): Boolean {
    if (mime.isNotBlank()) return mime.lowercase().startsWith("image/")
    return name.substringAfterLast('.', "").lowercase() in setOf("jpg", "jpeg", "png", "webp", "gif", "heic", "heif", "avif")
  }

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
      local.forEach { out += FeaturePhoto("blob:${it.id}", it.fileName, PhotoSource.Local(it.filePath)) }
      val localNames = local.map { it.fileName }.toSet()
      descriptors(properties).filter { it.name !in localNames }.forEachIndexed { i, d ->
        out += FeaturePhoto("form:$i:${d.url}", d.name, PhotoSource.Remote(d.url))
      }
      val client = app.portal
      if (layer.attachmentsEnabled && onPortal && client != null && app.connectivity.online.value) {
        try {
          client.listAttachments(ref.dataLayerId, ref.layerKey, ref.globalId)
            .filter { isImage(it.mime, it.fileName) }
            .forEach { a ->
              val url = a.storageUrl ?: return@forEach
              out += FeaturePhoto("att:${a.id}", a.fileName, PhotoSource.Remote(url))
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
      decode(bytes, maxEdge)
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

  /** Decode [bytes] no larger than [maxEdge] on the long side, without ever holding the full-size bitmap. */
  fun decode(bytes: ByteArray, maxEdge: Int): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    val opts = BitmapFactory.Options().apply { inSampleSize = sampleSize(bounds.outWidth, bounds.outHeight, maxEdge) }
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
  }

  /** The power-of-two shrink that keeps the long side at or above [maxEdge] (or the picture's own size when smaller). */
  fun sampleSize(width: Int, height: Int, maxEdge: Int): Int {
    var sample = 1
    val longest = maxOf(width, height)
    while (longest / (sample * 2) >= maxEdge) sample *= 2
    return sample
  }

  private fun sha256(text: String): String =
    MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }
}
