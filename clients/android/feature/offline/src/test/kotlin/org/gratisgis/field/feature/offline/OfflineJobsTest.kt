// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import org.gratisgis.field.feature.sync.DownloadProgress
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class OfflineJobsTest {

  @Test
  fun aSecondStartForTheSameCollectionIsIgnoredWhileOneRuns() {
    val scope = TestScope(StandardTestDispatcher())
    val jobs = OfflineJobs(scope)
    val gate = CompletableDeferred<Unit>()
    var runs = 0
    assertTrue(jobs.start("c", OfflineJob.Kind.Collection) { runs++; gate.await() })
    scope.runCurrent()
    assertFalse(jobs.start("c", OfflineJob.Kind.Area, "a") { runs++ })
    assertTrue(jobs.start("other", OfflineJob.Kind.Collection) { runs++ })
    gate.complete(Unit)
    scope.advanceUntilIdle()
    assertEquals(2, runs)
  }

  @Test
  fun progressIsPublishedAndAFinishedJobStaysUntilDismissed() {
    val scope = TestScope(StandardTestDispatcher())
    val jobs = OfflineJobs(scope)
    jobs.start("c", OfflineJob.Kind.Area, "a") { onProgress ->
      onProgress(DownloadProgress(phase = "packages", detail = "North", packageBytes = 5, packageTotal = 10))
    }
    scope.advanceUntilIdle()
    val done = jobs.jobs.value.getValue("c")
    assertFalse(done.running)
    assertNull(done.error)
    assertEquals(5L, done.progress?.packageBytes)
    assertEquals("a", done.areaId)
    jobs.dismiss("c")
    assertTrue(jobs.jobs.value.isEmpty())
  }

  @Test
  fun aFailureIsKeptWithItsMessageAndAllowsANewStart() {
    val scope = TestScope(StandardTestDispatcher())
    val jobs = OfflineJobs(scope)
    jobs.start("c", OfflineJob.Kind.Collection) { error("no route to host") }
    scope.advanceUntilIdle()
    val failed = jobs.jobs.value.getValue("c")
    assertFalse(failed.running)
    assertEquals("no route to host", failed.error)
    assertTrue(jobs.start("c", OfflineJob.Kind.Collection) { })
    scope.advanceUntilIdle()
    assertNull(jobs.jobs.value.getValue("c").error)
  }

  @Test
  fun dismissLeavesARunningJobAlone() {
    val scope = TestScope(StandardTestDispatcher())
    val jobs = OfflineJobs(scope)
    val gate = CompletableDeferred<Unit>()
    jobs.start("c", OfflineJob.Kind.Collection) { gate.await() }
    scope.runCurrent()
    jobs.dismiss("c")
    assertTrue(jobs.jobs.value.getValue("c").running)
    gate.complete(Unit)
    scope.advanceUntilIdle()
  }

  @Test
  fun onlyAJobThatEndedWellHasAFinishedSerial() {
    val kind = OfflineJob.Kind.Collection
    assertNull(OfflineJob(kind, running = true, serial = 4).finishedSerial())
    assertNull(OfflineJob(kind, running = false, error = "no signal", serial = 4).finishedSerial())
    assertEquals(4L, OfflineJob(kind, running = false, serial = 4).finishedSerial())
  }
}
