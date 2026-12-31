// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.outbox

import java.io.File
import java.io.OutputStream
import java.time.Instant
import java.time.OffsetDateTime
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.QueueEntity

/** What one saved copy holds: a single collection's unsent records and the photos that belong to them. */
data class RescueInput(
  val collectionId: String,
  val title: String,
  val userId: String,
  val exportedAt: Instant,
  val rows: List<QueueEntity>,
  val blobs: List<BlobEntity>,
)

/**
 * The "Save unsent records to a file" zip. Same layout as the web app's saved copy
 * (`pending-edits.json` plus `files/<id>/<name>`), so the portal's one import reads
 * a copy from any app. Plain, readable JSON on purpose: a person can open it and
 * see what is in it. Photos are copied to the zip as bytes, one at a time, so a
 * large set does not have to fit in memory.
 */
object RescueFile {
  private val pretty = Json { prettyPrint = true }
  private val lenient = Json { ignoreUnknownKeys = true }

  const val KIND = "gratisgis-offline-recovery"

  /** A name that is safe as a path segment and as a file on the phone. */
  fun safeName(name: String, fallback: String): String {
    val cleaned = name.replace(Regex("[^\\w.\\- ]+"), "_").take(120)
    return if (cleaned.isBlank() || cleaned.all { it == '.' }) fallback else cleaned
  }

  /** What the copy is called when the collection is no longer on the phone: never its raw id, which means nothing to a person. */
  const val REMOVED_TITLE = "Removed collection"

  /** The collection's own title, or [REMOVED_TITLE] when the collection is gone or has no title. */
  fun titleFor(stored: String?): String = stored?.trim()?.takeIf { it.isNotEmpty() } ?: REMOVED_TITLE

  /** [name], or [name] with -2, -3 and so on before the extension when [used] already holds it, so one file never replaces another. */
  fun uniqueName(name: String, used: MutableSet<String>): String {
    val stem = name.removeSuffix(".zip")
    var candidate = name
    var n = 2
    while (!used.add(candidate)) candidate = "$stem-${n++}.zip"
    return candidate
  }

  /** `pending-<collection>-<user>-<day>.zip`, readable by a person. */
  fun fileName(title: String, userId: String, exportedAt: Instant): String {
    fun slug(text: String, fallback: String): String =
      text.lowercase().replace(Regex("[^a-z0-9]+"), "-").trim('-').take(40).ifEmpty { fallback }
    val day = exportedAt.toString().take(10)
    return "pending-${slug(title, "collection")}-${slug(userId, "user")}-$day.zip"
  }

  /** The manifest the portal import reads. Exposed so a test can check it without a zip. */
  fun manifest(input: RescueInput, files: List<RescuedFile>): JsonObject = buildJsonObject {
    put("kind", KIND)
    put("version", 1)
    put("dataCollectionId", input.collectionId)
    put("deploymentTitle", input.title)
    put("userId", input.userId)
    put("exportedAt", input.exportedAt.toString())
    put("note", "These edits and files had not synced when this copy was saved. They are not a portal backup.")
    put("records", buildJsonArray {
      input.rows.forEach { r ->
        add(buildJsonObject {
          put("id", r.id)
          put("op", r.op)
          put("dataLayerId", r.dataLayerId)
          put("layerKey", r.layerKey)
          put("globalId", r.globalId)
          put("geometry", parseOrNull(r.geometryJson))
          put("properties", parseOrNull(r.propertiesJson))
          put("queuedAt", r.queuedAt)
          put("schemaHash", r.schemaHash)
          put("baseObservationId", r.baseObservationId?.let { JsonPrimitive(it) } ?: JsonNull)
          put("syncStatus", r.syncStatus)
          put("failure", parseOrNull(r.failureJson))
          put("ownerUserId", r.ownerUserId?.let { JsonPrimitive(it) } ?: JsonNull)
        })
      }
    })
    put("files", buildJsonArray {
      files.forEach { f ->
        add(buildJsonObject {
          put("blobId", f.blob.id)
          put("dataLayerId", f.blob.dataLayerId)
          put("layerKey", f.blob.layerKey)
          put("fieldKey", f.blob.fieldKey?.let { JsonPrimitive(it) } ?: JsonNull)
          put("capturedAt", f.blob.capturedAt)
          put("globalId", f.blob.globalId)
          put("fileName", f.blob.fileName)
          put("mimeType", f.blob.mimeType)
          put("sizeBytes", f.file.length())
          put("path", f.path)
        })
      }
    })
  }

  /** A photo that is still on the phone, with where it goes in the zip. */
  data class RescuedFile(val blob: BlobEntity, val file: File, val path: String)

  /** The photos whose bytes are still on disk, with their zip paths. */
  fun rescuedFiles(blobs: List<BlobEntity>): List<RescuedFile> = blobs.mapNotNull { b ->
    val f = File(b.filePath)
    if (!f.isFile) null else RescuedFile(b, f, "files/${b.id}/${safeName(b.fileName, "file")}")
  }

  fun write(input: RescueInput, out: OutputStream) {
    val files = rescuedFiles(input.blobs)
    ZipOutputStream(out).use { zip ->
      zip.putNextEntry(ZipEntry("pending-edits.json"))
      zip.write(pretty.encodeToString(JsonElement.serializer(), manifest(input, files)).toByteArray(Charsets.UTF_8))
      zip.closeEntry()
      zip.putNextEntry(ZipEntry("README.txt"))
      zip.write(readme(input, files.size).toByteArray(Charsets.UTF_8))
      zip.closeEntry()
      files.forEach { f ->
        zip.putNextEntry(ZipEntry(f.path))
        f.file.inputStream().use { it.copyTo(zip) }
        zip.closeEntry()
      }
    }
  }

  private fun readme(input: RescueInput, photos: Int): String = buildString {
    appendLine("GratisGIS Field: unsent records from ${input.title}")
    appendLine("Saved ${input.exportedAt} by ${input.userId}.")
    appendLine()
    appendLine("${input.rows.size} record(s) and $photos photo(s) had not reached the portal.")
    appendLine("To add them: open this collection in the portal's field view, choose More, then")
    appendLine("\"Add work from a saved copy\", and pick this file. A record the portal already")
    appendLine("has is not added a second time, so it is safe to try more than once. The records are")
    appendLine("added under the account that does the import.")
    appendLine()
    appendLine("This file is not encrypted. It holds the records and photos as they are, so keep it")
    appendLine("to people who may see them.")
  }

  private fun parseOrNull(text: String?): JsonElement {
    if (text.isNullOrBlank()) return JsonNull
    return runCatching { lenient.parseToJsonElement(text) }.getOrDefault(JsonNull)
  }

  /**
   * Whether anything has been stuck long enough to offer the file: a record or photo
   * queued more than [minAgeMinutes] ago that is not being sent right now.
   */
  fun offer(rows: List<OutboxRow>, photoQueuedAt: List<String>, now: Instant, minAgeMinutes: Long = 60): Boolean {
    val cutoff = now.minusSeconds(minAgeMinutes * 60)
    fun old(text: String) = runCatching { OffsetDateTime.parse(text).toInstant().isBefore(cutoff) }
      .recoverCatching { Instant.parse(text).isBefore(cutoff) }.getOrDefault(false)
    return rows.any { it.status != OutboxStatus.Sending && old(it.queuedAt) } || photoQueuedAt.any(::old)
  }
}
