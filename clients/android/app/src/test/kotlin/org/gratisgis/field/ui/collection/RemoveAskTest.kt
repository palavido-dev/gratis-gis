// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.collection

import org.gratisgis.field.feature.offline.RemovalPreview
import org.gratisgis.field.ui.network.NetworkHost
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RemoveAskTest {
  private val net = NetworkHost.SavedCopy("n1", "Water mains", 4096)

  @Test fun theSavedNetworkGoesWithTheCollectionUnlessTheBoxIsUntickedAndTheChoiceSurvivesTheSecondQuestion() {
    val ask = RemoveAsk(RemovalPreview(unsentEdits = 2, drafts = 1, photos = 0, bytes = 10), network = net)
    assertTrue("on by default, also when unsent work is listed", ask.alsoNetwork)
    val final = ask.copy(final = true)
    assertTrue(final.alsoNetwork)
    assertEquals(net, final.network)
    assertFalse(ask.copy(alsoNetwork = false).copy(final = true).alsoNetwork)
  }

  @Test fun aNetworkAnotherCollectionUsesIsNotOfferedButIsSaidToStay() {
    val ask = RemoveAsk(RemovalPreview(0, 0, 0, 0), network = null, networkKept = true)
    assertEquals(null, ask.network)
    assertTrue(ask.networkKept)
  }
}
