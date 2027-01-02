// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.collection

import org.gratisgis.field.core.network.PortalError
import org.junit.Assert.assertEquals
import org.junit.Test

class FormFetchProblemTest {
  @Test
  fun aLostConnectionIsToldAsNeedingOne() {
    assertEquals(FormFetchProblem.NoConnection, FormFetchProblem.of(java.net.UnknownHostException("portal")))
    assertEquals(FormFetchProblem.NoConnection, FormFetchProblem.of(java.net.SocketTimeoutException()))
  }

  @Test
  fun anExpiredSignInAsksForANewOne() {
    assertEquals(FormFetchProblem.SignIn, FormFetchProblem.of(PortalError.Auth(401, "expired")))
  }

  @Test
  fun aRefusalSaysTheAccountHasNoAccess() {
    assertEquals(FormFetchProblem.NoAccess, FormFetchProblem.of(PortalError.Auth(403, "forbidden")))
    // A collection deleted or unshared since the list loaded answers 404.
    assertEquals(FormFetchProblem.NoAccess, FormFetchProblem.of(PortalError.NotFound("gone")))
  }

  @Test
  fun anythingElseSaysItCouldNotFetchAndToTryAgain() {
    assertEquals(FormFetchProblem.Other, FormFetchProblem.of(PortalError.Server(500, "boom")))
    assertEquals(FormFetchProblem.Other, FormFetchProblem.of(IllegalStateException("x")))
  }
}
