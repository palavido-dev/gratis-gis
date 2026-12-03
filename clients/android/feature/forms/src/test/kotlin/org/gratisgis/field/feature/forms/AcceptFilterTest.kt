// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import org.gratisgis.field.feature.forms.model.AcceptFilter
import org.junit.Assert.assertEquals
import org.junit.Test

class AcceptFilterTest {

  @Test
  fun noFilterAcceptsAnything() {
    assertEquals(listOf("*/*"), AcceptFilter.mimeTypes(null))
    assertEquals(listOf("*/*"), AcceptFilter.mimeTypes("  "))
  }

  @Test
  fun extensionsAndTypesBecomeMimeTypes() {
    assertEquals(
      listOf("application/pdf", "image/*"),
      AcceptFilter.mimeTypes(".pdf, application/pdf, image/*"),
    )
    assertEquals(listOf("image/png", "image/jpeg"), AcceptFilter.mimeTypes(".PNG,.jpg"))
  }

  @Test
  fun anExtensionThePickerCannotBeToldAboutLetsAnyFileThrough() {
    assertEquals(listOf("*/*"), AcceptFilter.mimeTypes(".pdf,.xyz"))
  }
}
