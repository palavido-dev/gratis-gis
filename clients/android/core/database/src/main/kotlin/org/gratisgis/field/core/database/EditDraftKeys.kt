// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

/** Where an unfinished edit of a record is kept (the form table): one row per person, portal and record. */
object EditDraftKeys {
  const val ROOT = "editdraft/"

  /** Every unfinished edit of one person on one portal, or of one collection of theirs. */
  fun prefix(account: AccountScope, collectionId: String? = null): String =
    "$ROOT${account.portal}/${account.userId}/" + (collectionId?.let { "$it/" } ?: "")

  /** The key of one record's kept edit. */
  fun record(account: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String): String =
    "${prefix(account, collectionId)}$dataLayerId/$layerKey/$globalId"

  /** What follows the portal in a record's key: the same for one person's edit of one record at every address. */
  fun tail(account: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String): String =
    "/${account.userId}/$collectionId/$dataLayerId/$layerKey/$globalId"
}
