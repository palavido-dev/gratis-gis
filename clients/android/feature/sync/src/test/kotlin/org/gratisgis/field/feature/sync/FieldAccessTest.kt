// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FieldAccessTest {
  private val answer = """{"collectionId":"c1","layers":[
    {"dataLayerId":"dl1","layerKey":"pts","canAdd":false,"canEdit":true,"canDelete":false,"editRows":"all","via":"collection"},
    {"dataLayerId":"dl1","layerKey":"visits","canAdd":true,"canEdit":true,"canDelete":true,"editRows":"own","via":"layer"}]}"""

  @Test
  fun readsWhatThePortalSaidPerLayerAndIgnoresTheRest() {
    val access = CollectionFieldAccess.decode(answer)!!
    val pts = access.entry("dl1", "pts")!!
    assertFalse(pts.canAdd)
    assertTrue(pts.canEdit)
    assertFalse(pts.ownRowsOnly)
    assertTrue(access.entry("dl1", "visits")!!.ownRowsOnly)
    assertNull(access.entry("dl1", "other"))
  }

  @Test
  fun survivesBeingStoredAndReadBack() {
    val access = CollectionFieldAccess.decode(answer)!!
    assertEquals(access, CollectionFieldAccess.decode(access.encode()))
    assertNull(CollectionFieldAccess.decode("not json"))
    assertNull(CollectionFieldAccess.decode(null))
  }

  @Test
  fun anAddOnlyShareStillLetsACollectorEditAndDiscardTheirOwnUnsentRecord() {
    val addOnly = LayerFieldAccess("dl1", "pts", canAdd = true, canEdit = false, canDelete = false, editRows = "own")
    assertTrue(addOnly.mayEdit(queued = true, addable = true))
    assertTrue(addOnly.mayDelete(queued = true, addable = true))
    assertFalse("on the server it needs edit rights", addOnly.mayEdit(queued = false, addable = true))
    val editOnly = LayerFieldAccess("dl1", "pts", canAdd = false, canEdit = true, canDelete = false, editRows = "all")
    assertFalse("nothing to keep editing without add", editOnly.mayEdit(queued = true, addable = true))
    assertTrue(editOnly.mayEdit(queued = false, addable = false))
    assertFalse(editOnly.mayDelete(queued = false, addable = false))
    val none: LayerFieldAccess? = null
    assertTrue(none.mayEdit(queued = false, addable = true))
    assertFalse(none.mayEdit(queued = true, addable = false))
  }
}
