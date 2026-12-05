// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import org.junit.Assert.assertEquals
import org.junit.Test

class FocusZoomTest {
  @Test
  fun zoomedOutGoesInToTheWorkingZoom() = assertEquals(17.0, MapController.focusZoom(12.0, 17.0), 0.0)

  @Test
  fun anUsefulZoomIsKept() = assertEquals(18.2, MapController.focusZoom(18.2, 17.0), 0.0)

  @Test
  fun tooTightComesBackOut() = assertEquals(MapController.FOCUS_MAX_ZOOM, MapController.focusZoom(21.5, 17.0), 0.0)

  @Test
  fun theMapStopsBelowWhereTheBasemapRunsOut() = assertEquals(true, MapController.MAX_ZOOM > MapController.FOCUS_MAX_ZOOM)
}
