// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import androidx.camera.video.VideoRecordEvent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoLimitsTest {
  private val mb = 1024L * 1024

  @Test
  fun aFormWithNoLimitAllowsSixtySecondsAndAnyLimitStaysInRange() {
    assertEquals(60, VideoLimits.seconds(null))
    assertEquals(15, VideoLimits.seconds(15))
    assertEquals(1, VideoLimits.seconds(0))
    assertEquals(600, VideoLimits.seconds(100_000))
  }

  @Test
  fun theRecorderStopsBelowThePortalCapSoTheClipIsNeverRefused() {
    assertTrue(VideoLimits.SIZE_LIMIT < MediaSaver.MAX_ATTACHMENT_BYTES)
    assertEquals(24 * mb, VideoLimits.SIZE_LIMIT)
    for (s in listOf(1, 10, 60, 300, 600)) assertTrue(VideoLimits.mostBytes(s) <= VideoLimits.SIZE_LIMIT)
  }

  @Test
  fun aShortClipNeedsLessRoomThanALongOne() {
    assertTrue(VideoLimits.mostBytes(10) < VideoLimits.mostBytes(60))
    assertEquals(VideoLimits.SIZE_LIMIT, VideoLimits.mostBytes(60))
  }

  @Test
  fun aPhoneWithoutRoomForAWholeClipPlusSpareIsRefused() {
    val need = VideoLimits.mostBytes(60) + VideoLimits.SPARE_BYTES
    assertTrue(VideoLimits.hasRoom(need, 60))
    assertFalse(VideoLimits.hasRoom(need - 1, 60))
    assertFalse(VideoLimits.hasRoom(5 * mb, 60))
    assertTrue(VideoLimits.hasRoom(60 * mb, 10))
  }

  @Test
  fun aClipIsKeptWhenItEndedInAWayThatLeavesAPlayableFileAndHasContent() {
    for (e in listOf(
      VideoRecordEvent.Finalize.ERROR_NONE,
      VideoRecordEvent.Finalize.ERROR_FILE_SIZE_LIMIT_REACHED,
      VideoRecordEvent.Finalize.ERROR_DURATION_LIMIT_REACHED,
      VideoRecordEvent.Finalize.ERROR_INSUFFICIENT_STORAGE,
      VideoRecordEvent.Finalize.ERROR_SOURCE_INACTIVE,
    )) assertTrue("error $e", VideoLimits.keep(e, 1_000))
  }

  @Test
  fun anEmptyFileOrAFailedRecordingIsNotKept() {
    assertFalse(VideoLimits.keep(VideoRecordEvent.Finalize.ERROR_NONE, 0))
    assertFalse(VideoLimits.keep(VideoRecordEvent.Finalize.ERROR_NO_VALID_DATA, 1_000))
    assertFalse(VideoLimits.keep(VideoRecordEvent.Finalize.ERROR_ENCODING_FAILED, 1_000))
    assertFalse(VideoLimits.keep(VideoRecordEvent.Finalize.ERROR_RECORDER_ERROR, 1_000))
  }

  @Test
  fun theQuestionsOwnCapIsUsedWhenSmallerAndNeverAboveThePortals() {
    assertEquals(MediaSaver.MAX_ATTACHMENT_BYTES, VideoLimits.capFor(null))
    assertEquals(10 * mb, VideoLimits.capFor(10 * mb))
    assertEquals(MediaSaver.MAX_ATTACHMENT_BYTES, VideoLimits.capFor(500 * mb))
    assertEquals(MediaSaver.MAX_ATTACHMENT_BYTES, VideoLimits.capFor(0))
    // The recorder stops a little under the cap, so a finished file is never over what the form allows.
    assertEquals(9 * mb, VideoLimits.limitFor(10 * mb))
    assertEquals(VideoLimits.SIZE_LIMIT, VideoLimits.limitFor(null))
    assertTrue(VideoLimits.limitFor(1 * mb) <= 1 * mb)
    assertTrue(VideoLimits.limitFor(1 * mb) > 0)
  }

  @Test
  fun aSmallerCapNeedsLessRoom() {
    val small = VideoLimits.limitFor(5 * mb)
    assertTrue(VideoLimits.mostBytes(60, small) <= small)
    assertTrue(VideoLimits.hasRoom(30 * mb, 60, small))
    assertFalse(VideoLimits.hasRoom(30 * mb, 60))
  }

  @Test
  fun theClipIsTurnedTheWayThePhoneIsHeld() {
    assertEquals(android.view.Surface.ROTATION_0, VideoLimits.rotationFor(0))
    assertEquals(android.view.Surface.ROTATION_0, VideoLimits.rotationFor(350))
    assertEquals(android.view.Surface.ROTATION_270, VideoLimits.rotationFor(90))
    assertEquals(android.view.Surface.ROTATION_180, VideoLimits.rotationFor(180))
    assertEquals(android.view.Surface.ROTATION_90, VideoLimits.rotationFor(270))
  }

  @Test
  fun theRefusalNamesTheSizeInMegabytes() {
    assertEquals("10 MB", VideoLimits.megabytes(10 * mb))
    assertEquals("1 KB", VideoLimits.megabytes(100))
    assertEquals("512 KB", VideoLimits.megabytes(512 * 1024L))
    assertEquals("1 MB", VideoLimits.megabytes(1024 * 1024L))
  }
}
