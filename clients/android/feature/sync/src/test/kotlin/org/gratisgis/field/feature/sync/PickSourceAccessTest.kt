// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import java.io.IOException
import org.gratisgis.field.core.network.PortalError
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What a phone does with a layer it keeps for a pick question when the person's access changes: rows read under access
 * they no longer have must not stay.
 */
class PickSourceAccessTest {
  @Test
  fun unsharedOrDeletedMeansTheRowsGo() {
    assertTrue(OfflineDownloadRules.noLongerReadable(PortalError.Auth(403, "forbidden")))
    assertTrue(OfflineDownloadRules.noLongerReadable(PortalError.NotFound("gone")))
  }

  @Test
  fun anExpiredSignInOrAFailureToReachTheServerKeepsTheCopy() {
    assertFalse(OfflineDownloadRules.noLongerReadable(PortalError.Auth(401, "expired")))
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
}
