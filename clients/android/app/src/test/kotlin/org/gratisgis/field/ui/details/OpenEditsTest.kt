// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Which kept edits an edit screen has open, so the Outbox does not swap their versions behind it. */
class OpenEditsTest {
  @Test
  fun aKeyStaysOpenUntilEveryScreenThatOpenedItHasClosed() {
    val key = "editdraft/https://p/api/u1/c1/dl/pts/open-edits-test"
    EditDrafts.markOpen(key)
    EditDrafts.markOpen(key)
    assertTrue(key in EditDrafts.openKeys())
    EditDrafts.markClosed(key)
    assertTrue("one screen is still open", key in EditDrafts.openKeys())
    EditDrafts.markClosed(key)
    assertFalse(key in EditDrafts.openKeys())
    EditDrafts.markClosed(key)
    assertEquals("closing too often changes nothing", false, key in EditDrafts.openKeys())
  }
}
