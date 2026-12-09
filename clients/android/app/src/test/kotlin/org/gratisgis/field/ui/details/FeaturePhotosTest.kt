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
        """{"name":"Hydrant","pic":[{"name":"a.jpg","mimeType":"image/jpeg","sizeBytes":10,"url":"/api/portal/storage/private/feature-attachment/aaa.jpg","key":"feature-attachment/aaa.jpg"}],
            "sketch":[{"name":"b.png","mimeType":"image/png","url":"/api/portal/storage/private/feature-attachment/bbb.png"}]}""",
      ),
    )
    assertEquals(listOf("a.jpg", "b.png"), found.map { it.name })
    assertEquals("/api/portal/storage/private/feature-attachment/aaa.jpg", found.first().url)
  }

  @Test
  fun filesThatAreNotPicturesOrHaveNoAddressAreLeftOut() {
    val found = FeaturePhotos.descriptors(
      obj(
        """{"audio":[{"name":"note.m4a","mimeType":"audio/mp4","url":"/api/portal/storage/private/feature-attachment/a.m4a"}],
            "nourl":[{"name":"c.jpg","mimeType":"image/jpeg"}],
            "tags":["a","b"],
            "typeless":[{"name":"d.JPG","url":"/api/portal/storage/private/feature-attachment/d.jpg"}]}""",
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
  fun samplingNeverLeavesMoreThanOneAndAHalfTimesTheTarget() {
    assertEquals(1, PhotoBitmaps.sampleSize(300, 200, 320))
    assertEquals(4, PhotoBitmaps.sampleSize(4000, 3000, 800))
    // A 12 MP photo is never decoded at full size for the 2048 view.
    assertEquals(2, PhotoBitmaps.sampleSize(4000, 3000, 2048))
    assertEquals(16, PhotoBitmaps.sampleSize(4000, 3000, 320))
  }

  @Test
  fun photosInsideRepeatAnswersAreFound() {
    val found = FeaturePhotos.descriptors(
      obj(
        """{"visits":[{"when":"mon","pics":[{"name":"r1.jpg","mimeType":"image/jpeg","url":"/api/portal/storage/private/feature-attachment/r1.jpg"}]},
                      {"when":"tue","pics":[{"name":"r2.jpg","mimeType":"image/jpeg","url":"/api/portal/storage/private/feature-attachment/r2.jpg"}]}]}""",
      ),
    )
    assertEquals(listOf("r1.jpg", "r2.jpg"), found.map { it.name })
  }

  @Test
  fun theSameStoredObjectHasTheSameTailWhateverAddressNamesIt() {
    assertEquals("aaa.jpg", FeaturePhotos.storageTail("feature-attachment/aaa.jpg"))
    assertEquals("aaa.jpg", FeaturePhotos.storageTail("/api/portal/storage/private/feature-attachment/aaa.jpg"))
    assertEquals("aaa.jpg", FeaturePhotos.storageTail("https://p/api/storage/private/feature-attachment/o/org/aaa.jpg?x=1"))
  }

  @Test
  fun exifOrientationMapsToATurnAndAMirror() {
    assertEquals(0 to false, PhotoBitmaps.orientationTransform(1))
    assertEquals(90 to false, PhotoBitmaps.orientationTransform(6))
    assertEquals(270 to false, PhotoBitmaps.orientationTransform(8))
    assertEquals(180 to false, PhotoBitmaps.orientationTransform(3))
    assertEquals(0 to true, PhotoBitmaps.orientationTransform(2))
  }

  @Test
  fun onlyLayerAttachmentsCanBeDeletedHere() {
    val form = FeaturePhoto("form:0:u", "a.jpg", PhotoSource.Remote("u"))
    val onPortal = FeaturePhoto("att:1", "a.jpg", PhotoSource.Remote("u"), attachmentId = "1")
    val onPhone = FeaturePhoto("blob:2", "a.jpg", PhotoSource.Local("/x"), blobId = "2")
    assertFalse(form.deletable)
    assertTrue(onPortal.deletable)
    assertTrue(onPhone.deletable)
  }
}
