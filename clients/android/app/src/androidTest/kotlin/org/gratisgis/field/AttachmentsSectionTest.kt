// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertDoesNotExist
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.feature.forms.ui.ATTACHMENTS_PATH
import org.gratisgis.field.feature.forms.ui.AttachmentsSection
import org.gratisgis.field.feature.forms.ui.BlobInfo
import org.gratisgis.field.feature.forms.ui.ExistingAttachment
import org.gratisgis.field.feature.forms.ui.FormAttachments
import org.gratisgis.field.feature.forms.ui.FormCallbacks
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** A form with a photo question has one place to add photos: the record's own Photos section only lists, deletes and removes held ones. */
@RunWith(AndroidJUnit4::class)
class AttachmentsSectionTest {

  @get:Rule
  val compose = createComposeRule()

  private fun show(attachments: FormAttachments, blobs: Map<String, BlobInfo> = emptyMap()) {
    compose.setContent {
      GratisGISFieldTheme { AttachmentsSection(attachments, blobs, FormCallbacks(onAnswer = { _, _, _ -> })) }
    }
  }

  @Test
  fun withAddingOffAndPhotosOnTheRecordItListsThemWithADeleteAndNoAddButtons() {
    show(FormAttachments(ids = emptyList(), canAdd = false, existing = 1, existingItems = listOf(ExistingAttachment("a1", "one.jpg")), onDeleteExisting = {}))
    compose.onNodeWithTag("form.attachments.existing.name.a1").assertIsDisplayed()
    compose.onNodeWithTag("form.attachments.existing.delete.a1").assertIsDisplayed()
    compose.onNodeWithTag("form.photo.add.$ATTACHMENTS_PATH").assertDoesNotExist()
    compose.onNodeWithTag("form.photo.gallery.$ATTACHMENTS_PATH").assertDoesNotExist()
    compose.onNodeWithTag("form.attachments.existing").assertDoesNotExist()
  }

  @Test
  fun withAddingOffAndNothingToListTheSectionIsNotThere() {
    show(FormAttachments(ids = emptyList(), canAdd = false, existing = 2))
    compose.onNodeWithTag("form.input.$ATTACHMENTS_PATH").assertDoesNotExist()
  }

  @Test
  fun aHeldDraftPhotoCanStillBeRemovedWhenAddingIsOff() {
    show(
      FormAttachments(ids = listOf("b1"), canAdd = false),
      mapOf("b1" to BlobInfo("shot.jpg", "image/jpeg", 3L, "/nowhere/shot.jpg")),
    )
    compose.onNodeWithTag("form.photo.remove.$ATTACHMENTS_PATH.b1").assertIsDisplayed()
    compose.onNodeWithTag("form.photo.add.$ATTACHMENTS_PATH").assertDoesNotExist()
  }
}
