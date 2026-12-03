// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

/**
 * A file question's `accept` filter (the HTML attribute the web uses,
 * a list of extensions and MIME types) as the MIME types the system file
 * picker takes. An empty or unreadable filter lets any file be picked.
 */
object AcceptFilter {

  private val BY_EXTENSION = mapOf(
    "pdf" to "application/pdf",
    "png" to "image/png",
    "jpg" to "image/jpeg",
    "jpeg" to "image/jpeg",
    "gif" to "image/gif",
    "webp" to "image/webp",
    "txt" to "text/plain",
    "csv" to "text/csv",
    "json" to "application/json",
    "geojson" to "application/geo+json",
    "zip" to "application/zip",
    "doc" to "application/msword",
    "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xls" to "application/vnd.ms-excel",
    "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "mp3" to "audio/mpeg",
    "m4a" to "audio/mp4",
    "wav" to "audio/wav",
    "mp4" to "video/mp4",
  )

  fun mimeTypes(accept: String?): List<String> {
    val parts = accept.orEmpty().split(',').map { it.trim().lowercase() }.filter { it.isNotEmpty() }
    val types = parts.mapNotNull { p ->
      when {
        '/' in p -> p
        p.startsWith(".") -> BY_EXTENSION[p.removePrefix(".")]
        else -> null
      }
    }.distinct()
    // One unknown extension in the list means the picker cannot be told to
    // limit itself to it: let anything be picked rather than hide the file.
    val unknown = parts.any { it.startsWith(".") && BY_EXTENSION[it.removePrefix(".")] == null }
    return if (types.isEmpty() || unknown) listOf("*/*") else types
  }
}
