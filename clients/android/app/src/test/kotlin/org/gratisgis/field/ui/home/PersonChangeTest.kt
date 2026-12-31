// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PersonChangeTest {
  @Test
  fun anotherPersonIsAChange() = assertTrue(PersonChange.differs("a", "b"))

  @Test
  fun theSamePersonKeepsEverything() = assertFalse(PersonChange.differs("a", "a"))

  @Test
  fun nothingOpenIsNotAChange() = assertFalse(PersonChange.differs(null, "b"))
}
