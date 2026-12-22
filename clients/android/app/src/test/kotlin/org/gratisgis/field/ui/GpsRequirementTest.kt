// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class GpsRequirementTest {
  @Test
  fun readsTheRequiredMetres() {
    assertEquals(5.0, GpsRequirement.requiredM("""{"gpsAccuracy":{"requiredM":5}}""")!!, 0.0)
    assertEquals(2.5, GpsRequirement.requiredM("""{"gpsAccuracy":{"requiredM":2.5}}""")!!, 0.0)
  }

  @Test
  fun absentNullOrOutOfRangeIsNoRequirement() {
    assertNull(GpsRequirement.requiredM(null))
    assertNull(GpsRequirement.requiredM("{}"))
    assertNull(GpsRequirement.requiredM("not json"))
    assertNull(GpsRequirement.requiredM("""{"gpsAccuracy":{"requiredM":null}}"""))
    assertNull(GpsRequirement.requiredM("""{"gpsAccuracy":{"requiredM":0}}"""))
    assertNull(GpsRequirement.requiredM("""{"gpsAccuracy":{"requiredM":5000}}"""))
    assertNull(GpsRequirement.requiredM("""{"gpsAccuracy":{"requiredM":"5"}}"""))
  }
}

class ConfirmLocationTest {
  @Test
  fun onlyTrueTurnsItOn() {
    org.junit.Assert.assertTrue(ConfirmLocation.enabled("""{"confirmLocation":true}"""))
    org.junit.Assert.assertFalse(ConfirmLocation.enabled("""{"confirmLocation":false}"""))
    org.junit.Assert.assertFalse(ConfirmLocation.enabled("""{"confirmLocation":"true"}"""))
    org.junit.Assert.assertFalse(ConfirmLocation.enabled("""{"confirmLocation":null}"""))
    org.junit.Assert.assertFalse(ConfirmLocation.enabled("{}"))
    org.junit.Assert.assertFalse(ConfirmLocation.enabled(null))
    org.junit.Assert.assertFalse(ConfirmLocation.enabled("not json"))
  }
}

class CollectionNetworkTest {
  @Test
  fun readsTheLinkedNetworkOnly() {
    assertEquals("n-1", CollectionNetwork.id("""{"networkId":"n-1"}"""))
    assertNull(CollectionNetwork.id("""{"networkId":""}"""))
    assertNull(CollectionNetwork.id("""{"networkId":null}"""))
    assertNull(CollectionNetwork.id("""{"networkId":5}"""))
    assertNull(CollectionNetwork.id("{}"))
    assertNull(CollectionNetwork.id(null))
    assertNull(CollectionNetwork.id("not json"))
  }
}
