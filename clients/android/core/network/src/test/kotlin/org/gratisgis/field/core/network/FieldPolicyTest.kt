// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FieldPolicyTest {
  private val json = Json { ignoreUnknownKeys = true }

  private fun info(extra: String) = json.decodeFromString(
    PortalInfo.serializer(),
    """{"name":"P","version":"1","api":{"baseUrl":"https://p/api"},"auth":{"type":"oidc","issuer":"https://p/realms/r"}$extra}""",
  )

  @Test
  fun theProviderRequirementIsReadAndAnOlderPortalHasNone() {
    assertEquals(null, info("").auth.providerOnly)
    val raw = """{"name":"P","version":"1","api":{"baseUrl":"https://p/api"},"auth":{"type":"oidc","issuer":"https://p/realms/r","providerOnly":"entra"}}"""
    assertEquals("entra", json.decodeFromString(PortalInfo.serializer(), raw).auth.providerOnly)
    val none = """{"name":"P","version":"1","api":{"baseUrl":"https://p/api"},"auth":{"type":"oidc","issuer":"https://p/realms/r","providerOnly":null}}"""
    assertEquals(null, json.decodeFromString(PortalInfo.serializer(), none).auth.providerOnly)
  }

  @Test
  fun anOlderPortalKeepsTodaysBehaviour() {
    val policy = FieldPolicy.fromPortal(info("").fieldPolicy)
    assertEquals(FieldPolicy.DEFAULT, policy)
    assertTrue(policy.voiceAllowed)
    assertFalse(policy.voiceOnDeviceOnly)
    assertTrue(policy.trackLogs)
  }

  @Test
  fun thePortalsWordsAreRead() {
    val p = FieldPolicy.fromPortal(info(""","fieldPolicy":{"voice":"on_device","trackLogs":"off"}""").fieldPolicy)
    assertEquals(VoiceMode.ON_DEVICE, p.voice)
    assertTrue(p.voiceOnDeviceOnly)
    assertFalse(p.trackLogs)
    assertFalse(FieldPolicy.fromPortal(FieldPolicyWire(voice = "off")).voiceAllowed)
  }

  @Test
  fun aWordFromANewerPortalIsReadAsTheStrictestChoice() {
    val p = FieldPolicy.fromPortal(FieldPolicyWire(voice = "private_cloud", trackLogs = "paused"))
    assertEquals(VoiceMode.OFF, p.voice)
    assertFalse(p.trackLogs)
  }

  @Test
  fun managedConfigurationCanOnlyMakeItStricter() {
    val portal = FieldPolicy(VoiceMode.ON_DEVICE, trackLogs = false)
    // Managed says "on" and "on": it cannot loosen what the portal limits.
    assertEquals(portal, portal.stricterThan(FieldPolicy.fromManaged("on", "on")))
    // Managed says off: stricter than on-device.
    assertEquals(VoiceMode.OFF, portal.stricterThan(FieldPolicy.fromManaged("off", null)).voice)
    // Portal allows everything, managed limits it.
    val open = FieldPolicy.DEFAULT.stricterThan(FieldPolicy.fromManaged("on_device", "off"))
    assertEquals(FieldPolicy(VoiceMode.ON_DEVICE, trackLogs = false), open)
    // Nothing managed: the portal's setting stands.
    assertEquals(portal, portal.stricterThan(FieldPolicy.fromManaged(null, null)))
    // A managed word that is not understood limits rather than loosens.
    assertEquals(VoiceMode.OFF, FieldPolicy.fromManaged("ondevice", null).voice)
  }
}
