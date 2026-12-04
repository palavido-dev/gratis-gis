// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import androidx.exifinterface.media.ExifInterface
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

class GalleryExifTest {
  @Test fun upright_photos_are_not_rotated() {
    assertEquals(0, GalleryExif.rotationDegrees(ExifInterface.ORIENTATION_NORMAL))
    assertEquals(0, GalleryExif.rotationDegrees(ExifInterface.ORIENTATION_UNDEFINED))
  }

  @Test fun portrait_phone_photos_turn_a_quarter() {
    assertEquals(90, GalleryExif.rotationDegrees(ExifInterface.ORIENTATION_ROTATE_90))
    assertEquals(270, GalleryExif.rotationDegrees(ExifInterface.ORIENTATION_ROTATE_270))
    assertEquals(180, GalleryExif.rotationDegrees(ExifInterface.ORIENTATION_ROTATE_180))
  }

  @Test fun parses_the_exif_time() {
    assertEquals(Instant.parse("2026-12-03T14:05:09Z"), GalleryExif.parseTime("2026:12:03 14:05:09"))
  }

  @Test fun a_missing_or_garbled_time_is_null() {
    assertNull(GalleryExif.parseTime(null))
    assertNull(GalleryExif.parseTime(""))
    assertNull(GalleryExif.parseTime("0000:00:00 00:00:00"))
    assertNull(GalleryExif.parseTime("yesterday"))
  }
}
