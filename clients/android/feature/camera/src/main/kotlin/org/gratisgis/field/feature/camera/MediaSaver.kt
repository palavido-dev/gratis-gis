// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.BlobStore
import java.io.File
import java.io.InputStream
import java.time.Instant
import java.util.UUID

/** A picked file was bigger than the portal's attachment limit. */
class FileTooLargeException(val limitBytes: Long) : RuntimeException("File is larger than $limitBytes bytes")

/**
 * Stores a file that is not a camera frame (a signature, an audio clip,
 * a picked file) as a blob for one question of one record: app-private
 * file, `blob` row, held until the form is submitted. The same rules as
 * [PhotoSaver], so the drain uploads it the same way.
 */
class MediaSaver(private val store: BlobStore) {

  /** Keep [bytes] as a new blob. */
  suspend fun saveBytes(
    target: PhotoTarget,
    account: AccountScope,
    bytes: ByteArray,
    ext: String,
    mimeType: String,
    fileName: String,
    now: Instant = Instant.now(),
  ): BlobEntity = withContext(Dispatchers.IO) {
    val id = UUID.randomUUID().toString()
    val file = store.newFile(account, id, ext)
    try {
      file.writeBytes(bytes)
    } catch (t: Throwable) {
      file.delete()
      throw t
    }
    register(id, file, target, account, mimeType, fileName, now)
  }

  /**
   * Copy [input] into a new blob, refusing a file over [limitBytes] (the
   * portal refuses to sign a larger upload, so it could never be sent).
   */
  suspend fun copyFrom(
    target: PhotoTarget,
    account: AccountScope,
    input: InputStream,
    ext: String,
    mimeType: String,
    fileName: String,
    limitBytes: Long,
    now: Instant = Instant.now(),
  ): BlobEntity = withContext(Dispatchers.IO) {
    val id = UUID.randomUUID().toString()
    val file = store.newFile(account, id, ext)
    try {
      var total = 0L
      file.outputStream().use { out ->
        val buffer = ByteArray(64 * 1024)
        while (true) {
          val n = input.read(buffer)
          if (n < 0) break
          total += n
          if (total > limitBytes) throw FileTooLargeException(limitBytes)
          out.write(buffer, 0, n)
        }
      }
    } catch (t: Throwable) {
      file.delete()
      throw t
    }
    register(id, file, target, account, mimeType, fileName, now)
  }

  /** Make a row for a file already written at [file] (the recorder writes its own). */
  suspend fun register(
    id: String,
    file: File,
    target: PhotoTarget,
    account: AccountScope,
    mimeType: String,
    fileName: String,
    now: Instant = Instant.now(),
  ): BlobEntity {
    val row = BlobEntity(
      id = id,
      collectionId = target.collectionId,
      dataLayerId = target.dataLayerId,
      layerKey = target.layerKey,
      globalId = target.globalId,
      fieldKey = target.questionKey,
      fileName = fileName,
      mimeType = mimeType,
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
    return row
  }

  /** The portal's cap on one attachment (`FEATURE_ATTACHMENT_MAX_BYTES`): 25 MB. */
  companion object {
    const val MAX_ATTACHMENT_BYTES = 25L * 1024 * 1024

    /** A file extension safe for [org.gratisgis.field.core.database.BlobPaths]: lower-case letters and digits, up to 8. */
    fun safeExtension(name: String?, fallback: String): String {
      val ext = name?.substringAfterLast('.', "")?.lowercase().orEmpty()
      return if (Regex("[a-z0-9]{1,8}").matches(ext)) ext else fallback
    }
  }
}
