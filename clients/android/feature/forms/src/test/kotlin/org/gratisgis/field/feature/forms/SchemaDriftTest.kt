// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.feature.forms.model.SchemaDrift
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SchemaDriftTest {

  private val answers = JsonObject(mapOf("a" to JsonPrimitive("x")))

  @Test
  fun theHashRidesInTheSavedAnswersAndComesOffAgain() {
    val saved = SchemaDrift.stamp(answers, "abc123")
    assertEquals("abc123", SchemaDrift.capturedHash(saved))
    assertEquals(answers, SchemaDrift.strip(saved))
    // The engine must never see it.
    assertFalse(SchemaDrift.KEY in SchemaDrift.strip(saved))
  }

  @Test
  fun aDraftWithNoHashHasNothingToCompare() {
    assertNull(SchemaDrift.capturedHash(answers))
    assertEquals(answers, SchemaDrift.stamp(answers, null))
    assertFalse(SchemaDrift.drifted(null, "now"))
  }

  @Test
  fun driftIsADifferentHash() {
    assertTrue(SchemaDrift.drifted("old", "new"))
    assertFalse(SchemaDrift.drifted("same", "same"))
    assertFalse(SchemaDrift.drifted("old", null))
  }
}
