// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import org.gratisgis.field.core.database.FiledElsewhere
import org.gratisgis.field.core.database.QueuedNeed
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AddressMoveTest {
  private fun access(add: Boolean = false, edit: Boolean = false, delete: Boolean = false) =
    CollectionFieldAccess(listOf(LayerFieldAccess("dl", "pts", canAdd = add, canEdit = edit, canDelete = delete)))

  private fun need(op: String) = AddressMove.Needs(listOf(QueuedNeed("dl", "pts", op)), anyWrite = false)

  @Test
  fun eachKindOfWriteNeedsItsOwnRight() {
    assertTrue(AddressMove.permits(access(add = true), need("insert")))
    assertFalse(AddressMove.permits(access(edit = true), need("insert")))
    assertTrue(AddressMove.permits(access(edit = true), need("update")))
    assertFalse(AddressMove.permits(access(add = true), need("update")))
    assertTrue(AddressMove.permits(access(delete = true), need("delete")))
    assertFalse(AddressMove.permits(access(add = true, edit = true), need("delete")))
    assertFalse("an unknown kind of write is never allowed", AddressMove.permits(access(add = true, edit = true, delete = true), need("merge")))
  }

  @Test
  fun aLayerTheNewAddressDoesNotListFails() {
    assertFalse(AddressMove.permits(CollectionFieldAccess(emptyList()), need("insert")))
    assertFalse(AddressMove.permits(CollectionFieldAccess(listOf(LayerFieldAccess("other", "pts", canAdd = true))), need("insert")))
  }

  @Test
  fun everyWriteMustPassNotJustOne() {
    val needs = AddressMove.Needs(listOf(QueuedNeed("dl", "pts", "insert"), QueuedNeed("dl", "pts", "delete")), anyWrite = false)
    assertFalse(AddressMove.permits(access(add = true), needs))
    assertTrue(AddressMove.permits(access(add = true, delete = true), needs))
  }

  @Test
  fun draftsAndPhotosNeedSomeWriteRight() {
    val needs = AddressMove.Needs(emptyList(), anyWrite = true)
    assertFalse(AddressMove.permits(access(), needs))
    assertTrue(AddressMove.permits(access(edit = true), needs))
  }

  @Test
  fun keptEditsAreFoundByTheirPersonEvenWhenTheAddressHoldsSlashes() {
    val keys = listOf(
      "editdraft/https://old.example.org/api/u1/c1/dl/pts/g1",
      "editdraft/https://new.example.org/api/u1/c2/dl/pts/g2",
      "editdraft/https://old.example.org/api/u2/c3/dl/pts/g3",
      "editdraft/https://old.example.org/api/u1/c1/dl/pts/g4",
    )
    assertEquals(
      listOf(FiledElsewhere("c1", "https://old.example.org/api")),
      AddressMove.keptEditPairs(keys, "u1", "https://new.example.org/api"),
    )
  }

  @Test
  fun aKeptEditsCounterpartIsTheSameRecordUnderTheCurrentAddress() {
    val scope = org.gratisgis.field.core.database.AccountScope("u1", "https://new.example.org/api")
    val old = org.gratisgis.field.core.database.AccountScope("u1", "https://old.example.org/api")
    val key = org.gratisgis.field.core.database.EditDraftKeys.record(old, "c1", "dl", "pts", "g1")
    assertEquals(org.gratisgis.field.core.database.EditDraftKeys.record(scope, "c1", "dl", "pts", "g1"), AddressMove.counterpart(key, scope))
    assertNull("already under the current address", AddressMove.counterpart(org.gratisgis.field.core.database.EditDraftKeys.record(scope, "c1", "dl", "pts", "g1"), scope))
    assertNull("another person's", AddressMove.counterpart(org.gratisgis.field.core.database.EditDraftKeys.record(org.gratisgis.field.core.database.AccountScope("u2", old.portal), "c1", "dl", "pts", "g1"), scope))
  }

  @Test
  fun anOfferIsOnlyForThePersonAndAddressItWasMadeFor() {
    val offer = AddressMove.Offer("u1", "https://old/api", "https://new/api", listOf("c1"), 1, emptyMap())
    assertTrue(AddressMove.isFor(offer, org.gratisgis.field.core.database.AccountScope("u1", "https://new/api")))
    assertFalse("another person on the same address", AddressMove.isFor(offer, org.gratisgis.field.core.database.AccountScope("u2", "https://new/api")))
    assertFalse("the same person on another address", AddressMove.isFor(offer, org.gratisgis.field.core.database.AccountScope("u1", "https://other/api")))
    assertFalse("nobody signed in", AddressMove.isFor(offer, null))
  }

  @Test
  fun aClaimOlderThanTwoMinutesOrWithNoReadableTimeIsAbandoned() {
    val now = 1_800_000_000_000L
    assertTrue(org.gratisgis.field.core.database.QueueClaim.isFresh(java.time.Instant.ofEpochMilli(now - 119_000).toString(), now))
    assertFalse(org.gratisgis.field.core.database.QueueClaim.isFresh(java.time.Instant.ofEpochMilli(now - 120_000).toString(), now))
    assertFalse(org.gratisgis.field.core.database.QueueClaim.isFresh(null, now))
    assertFalse(org.gratisgis.field.core.database.QueueClaim.isFresh("not a time", now))
  }
}
