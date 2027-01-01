// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class PortalVersionTest {
  @Test
  fun bareNumberGetsOneV() = assertEquals("v2.1.2", portalVersionLabel("2.1.2"))

  @Test
  fun existingVIsNotDoubled() = assertEquals("v2.7.0", portalVersionLabel("v2.7.0"))

  @Test
  fun otherTextIsShownAsIs() = assertEquals("android-v0.3.0", portalVersionLabel("android-v0.3.0"))
}
