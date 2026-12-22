// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

/**
 * Records that were sent but whose photos are still waiting to go, for the unsent count at sign-out and in
 * Account. A record counts once however many photos it has, and only when its own queue row is gone (a record
 * still queued is already counted as that row). Held files wait for their form and parked ones for a person,
 * so neither counts as waiting to send. The same rule is on iOS.
 */
object PhotosWaiting {
  private val sendable = setOf(BlobStates.PENDING, BlobStates.UPLOADING, BlobStates.FAILED, BlobStates.INSERT_SENT)

  fun items(scope: AccountScope?, queue: List<QueueEntity>, blobs: List<BlobEntity>): Int {
    if (scope == null) return 0
    val queued = queue.filter { scope.ownsQueueRow(it) }.map { Triple(it.dataLayerId, it.layerKey, it.globalId) }.toSet()
    return blobs
      .filter { scope.ownsBlob(it) && scope.samePortal(it.portal) && it.state in sendable }
      .map { Triple(it.dataLayerId, it.layerKey, it.globalId) }
      .toSet()
      .count { it !in queued }
  }
}
