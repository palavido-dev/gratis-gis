// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class VideoAnswerTest {
  @Test
  fun aLengthIsWholeSecondsRoundedAndAClipWithContentIsNeverZero() {
    assertEquals(10, VideoAnswer.seconds(10_000))
    assertEquals(10, VideoAnswer.seconds(9_600))
    assertEquals(9, VideoAnswer.seconds(9_400))
    assertEquals(1, VideoAnswer.seconds(120))
    assertNull(VideoAnswer.seconds(0))
    assertNull(VideoAnswer.seconds(null))
  }

  @Test
  fun onlyAVideoAnswerCarriesALength() {
    val photo = BlobEntity(
      "p", "c", "dl", "pts", "g", "q", "p.jpg", "image/jpeg", 3, "/nope/p.jpg", "t", "u", "portal", BlobStates.HELD, 0, null, null, null, null,
    )
    assertNull(VideoAnswer.durationSec(photo))
  }
}
