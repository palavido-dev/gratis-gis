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
}
