// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class EntryPathsTest {
  @Test fun theRemovedEntrysAnswersGoAndLaterOnesMoveUp() {
    assertNull(EntryPaths.afterRemoval("visits[1].photo", "visits", 1))
    assertEquals("visits[1].photo", EntryPaths.afterRemoval("visits[2].photo", "visits", 1))
    assertEquals("visits[0].photo", EntryPaths.afterRemoval("visits[0].photo", "visits", 1))
  }

  @Test fun anotherGroupsAnswersAreNotTouched() {
    assertEquals("p", EntryPaths.afterRemoval("p", "visits", 0))
    assertEquals("other[3].photo", EntryPaths.afterRemoval("other[3].photo", "visits", 0))
  }

  @Test fun anAnswerInsideANestedGroupFollowsItsEntry() {
    assertEquals("visits[0].samples[2].photo", EntryPaths.afterRemoval("visits[1].samples[2].photo", "visits", 0))
    assertEquals("visits[0].samples[1].photo", EntryPaths.afterRemoval("visits[0].samples[2].photo", "visits[0].samples", 0))
  }
}
