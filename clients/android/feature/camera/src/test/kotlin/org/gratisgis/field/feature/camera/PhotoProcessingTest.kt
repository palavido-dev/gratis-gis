// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.time.Instant

class PhotoProcessingTest {
  @Test
  fun aLargePhotoIsScaledToTheLongestEdgeKeepingItsShape() {
    assertEquals(2048 to 1536, PhotoSizing.fit(4000, 3000))
    assertEquals(1536 to 2048, PhotoSizing.fit(3000, 4000))
  }

  @Test
  fun aSmallPhotoIsNeverEnlarged() {
    assertEquals(800 to 600, PhotoSizing.fit(800, 600))
    assertEquals(2048 to 1024, PhotoSizing.fit(2048, 1024))
  }

  @Test
  fun aVeryNarrowPhotoKeepsAtLeastOnePixel() {
    assertEquals(1 to 2048, PhotoSizing.fit(1, 100_000))
    assertThrows(IllegalArgumentException::class.java) { PhotoSizing.fit(0, 10) }
  }

  @Test
  fun thumbnailSampleSizeStaysAtOrAboveTheTarget() {
    assertEquals(1, PhotoSizing.sampleSize(200, 150, 160))
    assertEquals(8, PhotoSizing.sampleSize(2048, 1536, 160))
    assertEquals(16, PhotoSizing.sampleSize(4000, 3000, 160))
  }

  @Test
  fun theStampHasTimeAndOnlyWhatIsKnown() {
    val at = Instant.parse("2026-12-01T08:09:10Z")
    assertEquals(listOf("2026-12-01 08:09:10 UTC"), PhotoStamp.lines(at, null))
    assertEquals(
      listOf("2026-12-01 08:09:10 UTC", "37.774900, -122.419400", "±3 m"),
      PhotoStamp.lines(at, GeoFix(37.7749, -122.4194, 3.2f)),
    )
    assertEquals(2, PhotoStamp.lines(at, GeoFix(1.0, 2.0)).size)
  }
}
