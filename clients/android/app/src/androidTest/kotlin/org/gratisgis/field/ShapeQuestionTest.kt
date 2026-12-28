// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind
import org.gratisgis.field.feature.forms.ui.FormCallbacks
import org.gratisgis.field.feature.forms.ui.FormContent
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** A path or an area on a form: what is drawn, the button that opens the map, and Clear. */
@RunWith(AndroidJUnit4::class)
class ShapeQuestionTest {
  @get:Rule
  val compose = createComposeRule()

  private val area = FormQuestion(id = "area", type = "geoshape", kind = QuestionKind.GEOSHAPE, label = "Area", hint = null, placeholder = null)

  private val zone = FormQuestion(id = "zone", type = "area-buffer", kind = QuestionKind.AREA_BUFFER, label = "Zone", hint = null, placeholder = null)

  private fun show(response: JsonObject, onDraw: (String) -> Unit, onAnswer: (String, kotlinx.serialization.json.JsonElement?) -> Unit = { _, _ -> }) {
    compose.setContent {
      GratisGISFieldTheme {
        FormContent(
          questions = listOf(area, zone),
          snapshot = FormSnapshot(response = response),
          callbacks = FormCallbacks(
            onAnswer = { path, value, _ -> onAnswer(path, value) },
            onDrawShape = onDraw,
            describeShape = { _, answer -> if (answer == null) null else "3 points, 1.20 ha" },
          ),
        )
      }
    }
  }

  @Test
  fun anEmptyAreaOffersToDrawItAndOpensTheMap() {
    var opened: String? = null
    show(JsonObject(emptyMap()), onDraw = { opened = it })
    compose.onNodeWithTag("form.shape.summary.area").assertIsDisplayed()
    compose.onNodeWithTag("form.shape.draw.area").performClick()
    assertEquals("area", opened)
  }

  @Test
  fun aDrawnAreaIsReadOutAndCanBeCleared() {
    var cleared = false
    val drawn = Json.parseToJsonElement("""{"area":{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]]]}}""") as JsonObject
    show(drawn, onDraw = {}, onAnswer = { path, value -> cleared = path == "area" && value == null })
    compose.onNodeWithTag("form.shape.clear.area").performClick()
    assertEquals(true, cleared)
  }

  @Test
  fun anAreaBufferOffersToPlaceItAndOpensTheMap() {
    var opened: String? = null
    show(JsonObject(emptyMap()), onDraw = { opened = it })
    compose.onNodeWithTag("form.shape.draw.zone").performClick()
    assertEquals("zone", opened)
  }
}
