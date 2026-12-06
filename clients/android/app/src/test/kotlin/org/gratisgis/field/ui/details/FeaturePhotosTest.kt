// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FeaturePhotosTest {
  private fun obj(text: String) = Json.parseToJsonElement(text).jsonObject

  @Test
  fun formPhotoAnswersAreFoundWhateverTheQuestionIsCalled() {
    val found = FeaturePhotos.descriptors(
      obj(
        """{"name":"Hydrant","pic":[{"name":"a.jpg","mimeType":"image/jpeg","sizeBytes":10,"url":"https://p/api/storage/private/x/1","key":"x/1"}],
            "sketch":[{"name":"b.png","mimeType":"image/png","url":"https://p/api/storage/private/x/2"}]}""",
      ),
    )
    assertEquals(listOf("a.jpg", "b.png"), found.map { it.name })
    assertEquals("https://p/api/storage/private/x/1", found.first().url)
  }

  @Test
  fun filesThatAreNotPicturesOrHaveNoAddressAreLeftOut() {
    val found = FeaturePhotos.descriptors(
      obj(
        """{"audio":[{"name":"note.m4a","mimeType":"audio/mp4","url":"https://p/a"}],
            "nourl":[{"name":"c.jpg","mimeType":"image/jpeg"}],
            "tags":["a","b"],
            "typeless":[{"name":"d.JPG","url":"https://p/d"}]}""",
      ),
    )
    assertEquals(listOf("d.JPG"), found.map { it.name })
  }

  @Test
  fun anImageIsKnownByTypeThenByExtension() {
    assertTrue(FeaturePhotos.isImage("image/webp", "x"))
    assertFalse(FeaturePhotos.isImage("application/pdf", "x.jpg"))
    assertTrue(FeaturePhotos.isImage("", "x.heic"))
    assertFalse(FeaturePhotos.isImage("", "x.pdf"))
  }

  @Test
  fun samplingKeepsTheLongSideAtOrAboveTheTarget() {
    assertEquals(1, PhotoBitmaps.sampleSize(300, 200, 320))
    assertEquals(4, PhotoBitmaps.sampleSize(4000, 3000, 800))
    assertEquals(2, PhotoBitmaps.sampleSize(4000, 3000, 2048))
  }
}
