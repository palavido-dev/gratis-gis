// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import org.gratisgis.field.core.network.PortalError
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SignInProblemTest {
  @Test fun anUnknownHostIsATypingMistakeNotAStackTrace() {
    assertEquals(SignInProblem.UNKNOWN_HOST, SignInProblems.of(java.net.UnknownHostException("Unable to resolve host \"x\": No address associated with hostname")))
  }

  @Test fun aHostThatDoesNotAnswerIsUnreachable() {
    assertEquals(SignInProblem.UNREACHABLE, SignInProblems.of(java.net.ConnectException("failed to connect")))
    assertEquals(SignInProblem.UNREACHABLE, SignInProblems.of(java.net.SocketTimeoutException("timeout")))
  }

  @Test fun aCertificateProblemIsNamedAsOne() {
    assertEquals(SignInProblem.TLS, SignInProblems.of(javax.net.ssl.SSLHandshakeException("Trust anchor for certification path not found.")))
  }

  @Test fun theCleartextPolicyReadsAsNeedingHttps() {
    assertEquals(
      SignInProblem.HTTPS_ONLY,
      SignInProblems.of(java.io.IOException("CLEARTEXT communication to localhost not permitted by network security policy")),
    )
  }

  @Test fun anAnswerThatIsNotAPortalSaysSo() {
    assertEquals(SignInProblem.NOT_A_PORTAL, SignInProblems.of(IllegalArgumentException("Expected start of the object '{', but had '<' instead")))
  }

  @Test fun theSignInChecksOwnSentencesAreLeftAlone() {
    assertNull(SignInProblems.of(java.io.IOException("The sign-in server answered for a different address")))
    assertNull(SignInProblems.of(PortalError.forStatus(503, "Bad gateway", null)))
  }
}
