// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import java.io.IOException
import org.gratisgis.field.core.network.PortalError
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What a phone does with a layer when the person's access changes: rows read under access
 * they no longer have must not stay.
 */
class AccessRulesTest {
  @Test
  fun unsharedOrDeletedMeansTheRowsGo() {
    assertTrue(OfflineDownloadRules.noLongerReadable(PortalError.Auth(403, "forbidden", code = "layer_not_readable")))
    assertTrue(OfflineDownloadRules.noLongerReadable(PortalError.NotFound("gone", code = "layer_not_found")))
  }

  @Test
  fun anExpiredSignInOrAFailureToReachTheServerKeepsTheCopy() {
    assertFalse(OfflineDownloadRules.noLongerReadable(PortalError.Auth(401, "expired")))
    // A proxy's own 403 or 404 page, an older portal and a suspended organization carry no layer code: the rows stay.
    assertFalse(OfflineDownloadRules.noLongerReadable(PortalError.Auth(403, "forbidden")))
    assertFalse(OfflineDownloadRules.noLongerReadable(PortalError.NotFound("gone")))
    assertFalse(OfflineDownloadRules.noLongerReadable(PortalError.Auth(403, "suspended", code = "org_suspended")))
    assertFalse(OfflineDownloadRules.noLongerReadable(PortalError.Auth(403, "unavailable", code = "org_unavailable")))
    assertFalse(OfflineDownloadRules.noLongerReadable(PortalError.Auth(403, "read only", code = "org_read_only")))
    assertFalse(OfflineDownloadRules.noLongerReadable(IOException("no signal")))
    assertFalse(OfflineDownloadRules.noLongerReadable(PortalError.RateLimit(503, "busy", 30)))
  }

  @Test
  fun fewerRowsOrANarrowerAreaIsAChangedFingerprintAndTheLayerIsReadWhole() {
    // Own rows only, a tighter area, a hidden field or a narrowed share all change what the server hashes.
    assertTrue(OfflineDownloadRules.accessChanged("a1b2", "c3d4"))
    assertFalse(OfflineDownloadRules.accessChanged("a1b2", "a1b2"))
  }

  @Test
  fun aServerThatSendsNoFingerprintCannotSayAndTheLayerIsReadWhole() {
    assertTrue(OfflineDownloadRules.accessChanged("a1b2", null))
    assertTrue(OfflineDownloadRules.accessChanged(null, null))
  }

  @Test
  fun aCodedRefusalOfALayerIsNotAReasonToReadItWhole() {
    assertFalse(OfflineDownloadRules.shouldFallbackToFull(PortalError.NotFound("gone", code = "layer_not_found")))
    assertFalse(OfflineDownloadRules.shouldFallbackToFull(PortalError.Auth(403, "forbidden", code = "layer_not_readable")))
    assertTrue(OfflineDownloadRules.shouldFallbackToFull(PortalError.NotFound("older portal")))
  }

  @Test
  fun thePhoneKnowsFromTheVersionWhetherThePortalSendsTheLayerCodes() {
    assertTrue(OfflineDownloadRules.sendsLayerCodes("2.7.0"))
    assertTrue(OfflineDownloadRules.sendsLayerCodes("2.7.1"))
    assertTrue(OfflineDownloadRules.sendsLayerCodes("2.10.0"))
    assertTrue(OfflineDownloadRules.sendsLayerCodes("3.0.0"))
    assertTrue(OfflineDownloadRules.sendsLayerCodes("v2.8.0-rc1"))
    assertFalse(OfflineDownloadRules.sendsLayerCodes("2.6.9"))
    assertFalse(OfflineDownloadRules.sendsLayerCodes("2.1.2"))
    assertFalse(OfflineDownloadRules.sendsLayerCodes("1.9.0"))
    assertFalse("a version nobody can read counts as an older portal", OfflineDownloadRules.sendsLayerCodes("dev"))
    assertFalse(OfflineDownloadRules.sendsLayerCodes(null))
  }

  @Test
  fun aLayersItemIsDroppedOnABareNotFoundOnlyWhereThePortalNeverSendsCodes() {
    val bare = PortalError.NotFound("Item not found")
    val coded = PortalError.NotFound("gone", code = "layer_not_found")
    assertTrue("an older portal: a 404 drops it, as it always did", OfflineDownloadRules.itemLookupDropsLayer(bare, portalSendsLayerCodes = false))
    assertFalse("a portal with codes: a bare 404 keeps it", OfflineDownloadRules.itemLookupDropsLayer(bare, portalSendsLayerCodes = true))
    assertTrue(OfflineDownloadRules.itemLookupDropsLayer(coded, portalSendsLayerCodes = true))
    assertTrue(OfflineDownloadRules.itemLookupDropsLayer(coded, portalSendsLayerCodes = false))
    assertFalse(OfflineDownloadRules.itemLookupDropsLayer(PortalError.Auth(403, "forbidden"), portalSendsLayerCodes = false))
    assertFalse(OfflineDownloadRules.itemLookupDropsLayer(IOException("no signal"), portalSendsLayerCodes = false))
  }
}
