// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import org.gratisgis.field.core.network.PortalError
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.IOException

class LiveFailureTest {
  @Test fun anAnswerThatTheFeatureIsNotThereIsGone() {
    assertEquals(LiveFeature.Gone, liveFailure(PortalError.NotFound("missing")))
    assertEquals(LiveFeature.Gone, liveFailure(PortalError.Auth(403, "no", null)))
    assertEquals(LiveFeature.Gone, liveFailure(PortalError.Validation(422, "bad")))
    assertEquals(LiveFeature.Gone, liveFailure(PortalError.Conflict("conflict")))
  }

  @Test fun noAnswerIsUnreachable() {
    assertEquals(LiveFeature.Unreachable, liveFailure(PortalError.Server(502, "bad gateway")))
    assertEquals(LiveFeature.Unreachable, liveFailure(PortalError.RateLimit(429, "slow down", 5)))
    assertEquals(LiveFeature.Unreachable, liveFailure(IOException("timeout")))
    assertEquals(LiveFeature.Unreachable, liveFailure(RuntimeException("anything else")))
  }
}
