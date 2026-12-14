// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.feature.forms.ReadoutFile
import java.io.File
import java.util.UUID

/**
 * Opening a file of an answer (a PDF, a voice note, a signature) in whatever app on the phone shows that kind of file.
 * The bytes are copied to the cache under their own name, so the other app sees a real file name and extension, and
 * handed over through the app's file provider.
 */
object AttachedFiles {

  /** A file name that is safe to write, keeping its extension. */
  fun safeName(name: String): String {
    val cleaned = name.replace('/', '_').replace(':', '_').trim()
    return if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") "file" else cleaned
  }

  /**
   * The types handed to another app: documents, pictures, sound and plain data. The extension comes from whoever
   * collected the record, so anything else (a package to install, a script, a web page) is never offered to a viewer.
   */
  private val allowed = mapOf(
    "pdf" to "application/pdf",
    "jpg" to "image/jpeg", "jpeg" to "image/jpeg", "png" to "image/png", "webp" to "image/webp", "gif" to "image/gif",
    "heic" to "image/heic", "heif" to "image/heif",
    "m4a" to "audio/mp4", "mp3" to "audio/mpeg", "wav" to "audio/x-wav", "ogg" to "audio/ogg", "aac" to "audio/aac",
    "3gp" to "audio/3gpp", "amr" to "audio/amr", "opus" to "audio/ogg",
    "txt" to "text/plain", "csv" to "text/csv",
    "doc" to "application/msword",
    "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xls" to "application/vnd.ms-excel",
    "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "ppt" to "application/vnd.ms-powerpoint",
    "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  )

  /** The type for [name] if it is one of the allowed kinds, else null (the file is not opened). */
  fun mimeOf(name: String): String? = allowed[name.substringAfterLast('.', "").lowercase()]

  /** Where opened files are kept: the cache, so the system may clear them. */
  fun folder(app: FieldApplication): File = File(app.cacheDir, "opened-files")

  /** The file ready to hand over, or null when it cannot be had (offline and not on this phone, refused). */
  suspend fun prepare(app: FieldApplication, file: ReadoutFile): File? = withContext(Dispatchers.IO) {
    try {
      val bytes: ByteArray? = when {
        file.heldId != null -> app.blobStore.get(file.heldId!!)?.let { File(it.filePath) }?.takeIf { it.isFile }?.readBytes()
        file.url != null -> app.portal?.getBytes(file.url!!)
        else -> null
      }
      bytes ?: return@withContext null
      write(folder(app), file.name, bytes)
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (e: Throwable) {
      null
    }
  }

  /** Forget every file opened (sign-out: private files do not outlive the session). */
  fun clear(app: FieldApplication) {
    folder(app).deleteRecursively()
  }

  /** Writes [bytes] as [name] in a folder of its own under [root], so two files with one name do not meet. */
  fun write(root: File, name: String, bytes: ByteArray): File {
    val dir = File(root, UUID.randomUUID().toString()).apply { mkdirs() }
    return File(dir, safeName(name)).also { it.writeBytes(bytes) }
  }

  /** Shows [file]; false when no app on the phone can. */
  fun view(context: Context, app: FieldApplication, file: File): Boolean {
    val type = mimeOf(file.name) ?: return false
    val uri = FileProvider.getUriForFile(app, "${app.packageName}.diagnostics", file)
    val intent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(uri, type)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      if (context !is android.app.Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    return try {
      context.startActivity(intent)
      true
    } catch (e: ActivityNotFoundException) {
      false
    }
  }
}
