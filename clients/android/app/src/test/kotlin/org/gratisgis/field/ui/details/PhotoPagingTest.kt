// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PhotoPagingTest {
  @Test
  fun stepsStayInsideTheList() {
    assertEquals(2, PhotoPaging.target(page = 1, count = 5, delta = 1))
    assertEquals(0, PhotoPaging.target(page = 1, count = 5, delta = -1))
    assertNull(PhotoPaging.target(page = 0, count = 5, delta = -1))
    assertNull(PhotoPaging.target(page = 4, count = 5, delta = 1))
  }

  @Test
  fun aSinglePhotoHasNowhereToGo() {
    assertNull(PhotoPaging.target(page = 0, count = 1, delta = 1))
    assertNull(PhotoPaging.target(page = 0, count = 1, delta = -1))
  }
}
