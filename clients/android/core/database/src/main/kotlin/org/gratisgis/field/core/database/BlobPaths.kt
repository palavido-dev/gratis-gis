// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import java.io.File
import java.security.MessageDigest

/**
 * Where captured files live: `<root>/blobs/<account>/<id>.<ext>` in
 * app-private storage, never the shared gallery. The account folder
 * name is a hash of the portal and the user id, so two accounts on one
 * device never share a folder and an odd user id cannot make an odd
 * path.
 */
object BlobPaths {
  private const val DIR = "blobs"
  private val safeName = Regex("[A-Za-z0-9][A-Za-z0-9-]{0,63}")
  private val safeExt = Regex("[a-z0-9]{1,8}")

  fun accountFolder(scope: AccountScope): String {
    val digest = MessageDigest.getInstance("SHA-256").digest("${scope.portal}\n${scope.userId}".toByteArray(Charsets.UTF_8))
    return digest.joinToString("") { "%02x".format(it) }.take(32)
  }

  fun accountDir(root: File, scope: AccountScope): File = File(File(root, DIR), accountFolder(scope))

  /** The file for blob [id]. [id] and [ext] are checked, so neither can climb out of the folder. */
  fun fileFor(root: File, scope: AccountScope, id: String, ext: String = "jpg"): File {
    require(safeName.matches(id)) { "unsafe blob id" }
    require(safeExt.matches(ext)) { "unsafe extension" }
    return File(accountDir(root, scope), "$id.$ext")
  }

  /** Whether [file] is inside this root's blob folder, after resolving `..` and links. */
  fun isInside(root: File, file: File): Boolean {
    val base = File(root, DIR).canonicalFile
    val target = file.canonicalFile
    return target.path.startsWith(base.path + File.separator)
  }
}
