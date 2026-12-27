// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

/**
 * The account the device is working for right now: the signed-in
 * user's token `sub` and the portal they signed in to. Room keeps every
 * user's rows on a shared device, so every screen that lists or acts on
 * cached collections, drafts or queued edits goes through this.
 *
 * `portal` is the portal's API base URL as discovery returned it. A
 * user id is only unique within one portal's identity provider, so
 * both have to match.
 */
data class AccountScope(val userId: String, val portal: String) {

  /**
   * A cached collection is this account's only when this account
   * downloaded it on this portal. A row from before owners were
   * recorded belongs to nobody: it reads as not downloaded until the
   * next download claims it (and re-pulls its features).
   */
  fun ownsCollection(row: CollectionEntity): Boolean =
    row.ownerUserId == userId && row.portal == portal

  /**
   * Whether the cached features of this collection belong to another
   * account. The feature cache is keyed by collection id, not by account,
   * so a send from this account must not write into (or delete from) a
   * copy another account downloaded: on an own-rows layer that would put
   * this account's records into the other account's offline data. A
   * collection nobody owns (provisioned for capture, or from before
   * owners were recorded) and a missing row are not another's.
   */
  fun cacheBelongsToAnother(row: CollectionEntity?): Boolean =
    row != null && row.ownerUserId != null && !ownsCollection(row)

  /**
   * Whether this account's own downloaded copy of the collection is on the phone. Cached features and what is derived
   * from them (a record's details, the parents a new record can link to) are read only then, because the cache is keyed
   * by collection and holds whatever the last person to download it pulled.
   */
  fun hasDownloadedCopy(row: CollectionEntity?): Boolean =
    row != null && row.downloadedAt != null && ownsCollection(row)

  /**
   * Same rule as the queue's `isQueueRowOwnedBy` in shared-types: a
   * draft with no owner predates owners and belongs to whoever is
   * signed in, so work saved in good faith on an older build is not
   * stranded. Every draft saved from now on carries both.
   */
  fun ownsDraft(row: DraftEntity): Boolean =
    owns(row.ownerUserId, row.portal)

  /** A captured file is its account's, by the same rule as a draft. */
  fun ownsBlob(row: BlobEntity): Boolean =
    owns(row.ownerUserId, row.portal)

  /** A queued attachment delete is its account's, by the same rule as a captured file. */
  fun ownsAttachmentDelete(row: AttachmentDeleteEntity): Boolean =
    owns(row.ownerUserId, row.portal)

  /** See [ownsDraft]; the drain applies the same rule. */
  fun ownsQueueRow(row: QueueEntity): Boolean =
    owns(row.ownerUserId, row.portal)

  /** What a phone saved is listed only to the account that saved it, on the portal it saved it to. */
  fun ownsSubmission(row: SubmissionEntity): Boolean =
    row.ownerUserId == userId && row.portal == portal

  /** Whether a queue row recorded against `rowPortal` may be sent to
   *  this portal. A row with no portal predates the column. */
  fun samePortal(rowPortal: String?): Boolean = rowPortal == null || rowPortal == portal

  /** [ownsQueueRow]'s rule for a row known only by its owner and portal (the storage card's sums). */
  fun ownsWork(ownerUserId: String?, rowPortal: String?): Boolean = owns(ownerUserId, rowPortal)

  private fun owns(ownerUserId: String?, rowPortal: String?): Boolean =
    (ownerUserId == null || ownerUserId == userId) && samePortal(rowPortal)

  companion object {
    /** The key stored in the `portal` columns for an API base URL. */
    fun portalKey(apiBaseUrl: String): String = apiBaseUrl.trim().trimEnd('/')
  }
}
