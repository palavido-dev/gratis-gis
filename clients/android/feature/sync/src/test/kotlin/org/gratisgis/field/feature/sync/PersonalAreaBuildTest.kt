// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import org.gratisgis.field.core.network.OfflineArea
import org.gratisgis.field.core.network.OfflineAreaWithPackage
import org.gratisgis.field.core.network.OfflinePackageSummary
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PersonalAreaBuildTest {
  private fun pkg(status: String, error: String? = null) = OfflinePackageSummary(
    id = "p", areaId = "u-1", status = status, bbox = listOf(0.0, 0.0, 1.0, 1.0),
    minZoom = 0, maxZoom = 14, error = error, createdAt = "2026-12-14T00:00:00Z",
  )

  private fun row(
    current: OfflinePackageSummary? = null,
    pending: OfflinePackageSummary? = null,
    failure: OfflinePackageSummary? = null,
  ) = OfflineAreaWithPackage(
    area = OfflineArea("u-1", "Mine", listOf(0.0, 0.0, 1.0, 1.0), 0, 14, personal = true),
    current = current,
    pending = pending,
    lastFailure = failure,
  )

  @Test fun `an area with nothing listed is waiting`() {
    assertEquals(PersonalAreaBuild.Waiting, PersonalAreaBuild.of(emptyList()))
  }

  @Test fun `ready when every map is ready`() {
    assertEquals(PersonalAreaBuild.Ready, PersonalAreaBuild.of(listOf(row(current = pkg("ready")), row(current = pkg("ready")))))
  }

  @Test fun `waiting while a map is queued or building`() {
    assertEquals(PersonalAreaBuild.Waiting, PersonalAreaBuild.of(listOf(row(current = pkg("ready")), row(pending = pkg("building")))))
    assertEquals(PersonalAreaBuild.Waiting, PersonalAreaBuild.of(listOf(row())))
  }

  @Test fun `a failure with nothing pending is a failure`() {
    val state = PersonalAreaBuild.of(listOf(row(current = pkg("ready")), row(failure = pkg("failed", "No imagery here"))))
    assertTrue(state is PersonalAreaBuild.Failed)
    assertEquals("No imagery here", (state as PersonalAreaBuild.Failed).reason)
  }

  @Test fun `a rebuild in progress after a failure is still waiting`() {
    assertEquals(PersonalAreaBuild.Waiting, PersonalAreaBuild.of(listOf(row(pending = pkg("queued"), failure = pkg("failed", "x")))))
  }
}
