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

  @Test fun `an area the portal no longer lists is missing`() {
    assertEquals(PersonalAreaBuild.Missing, PersonalAreaBuild.of(emptyList()))
  }

  @Test fun `a refresh waits for the new build, not the old ready file`() {
    val row = row(current = pkg("ready"), pending = pkg("building"))
    assertEquals(PersonalAreaBuild.Ready, PersonalAreaBuild.of(listOf(row)))
    assertEquals(PersonalAreaBuild.Waiting, PersonalAreaBuild.of(listOf(row), rebuilding = true))
    assertEquals(PersonalAreaBuild.Ready, PersonalAreaBuild.of(listOf(row(current = pkg("ready"))), rebuilding = true))
  }

  @Test fun `retrying tries again after a dropped request and then gives up`() = kotlinx.coroutines.test.runTest {
    var calls = 0
    val got = retrying(attempts = 3, firstPauseMillis = 1) { if (++calls < 3) error("blip") else "ok" }
    assertEquals("ok", got)
    calls = 0
    val failure = runCatching { retrying(attempts = 3, firstPauseMillis = 1) { calls++; error("down") } }.exceptionOrNull()
    assertEquals(3, calls)
    assertEquals("down", failure?.message)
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
