// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.capture.CaptureTemplate
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind
import org.gratisgis.field.feature.forms.ui.FormCallbacks
import org.gratisgis.field.feature.forms.ui.FormContent
import org.gratisgis.field.feature.forms.voice.SpeechStatus
import org.gratisgis.field.feature.forms.voice.VoiceBar
import org.gratisgis.field.feature.forms.voice.VoiceInputState
import org.gratisgis.field.feature.forms.voice.VoiceMic
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.ui.voice.HandsFreeBar
import org.gratisgis.field.ui.voice.HandsFreeState
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The hands-free voice screen in each state it has, in light and dark and at the largest text, saved as pictures for
 * review. It is drawn from plain values: no recognizer, portal or sign-in is involved.
 */
@RunWith(AndroidJUnit4::class)
class VoiceScreenGalleryTest {

  @get:Rule
  val compose = fieldComposeRule()

  private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

  private fun question(id: String, label: String) =
    FormQuestion(id = id, type = "text", kind = QuestionKind.TEXT, label = label, hint = null, placeholder = null)

  private val questions = listOf(
    question("species", "Species"),
    question("cover", "Cover (%)"),
    question("flowering", "Flowering"),
    question("height", "Height (m)"),
  )
  private val snapshot = FormSnapshot(
    response = JsonObject(mapOf("species" to JsonPrimitive("California sagebrush"), "cover" to JsonPrimitive("40"))),
  )

  /** One picture: a name and what to put on the mic strips. */
  private class Shot(
    val status: SpeechStatus?,
    val partial: String? = null,
    val notCommand: String? = null,
    val saved: Int? = null,
    val line: String? = null,
    val form: Boolean = false,
  )

  private val shots = linkedMapOf(
    "map-listening" to Shot(SpeechStatus.Listening),
    "map-hearing" to Shot(SpeechStatus.Hearing, partial = "point cover forty"),
    "map-not-a-command" to Shot(SpeechStatus.Listening, notCommand = "joint"),
    "map-saved" to Shot(SpeechStatus.Listening, saved = 4, line = "Saved"),
    "form-just-set" to Shot(SpeechStatus.Hearing, partial = "cover forty", line = "Cover (%) set to 40", form = true),
  )

  @Composable
  private fun Screen(shot: Shot, dark: Boolean, fontScale: Float) {
    val base = LocalDensity.current
    CompositionLocalProvider(LocalDensity provides Density(base.density, fontScale)) {
      GratisGISFieldTheme(darkTheme = dark) {
        Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
          val mic = androidx.compose.runtime.remember { VoiceMic(context) }
          androidx.compose.runtime.SideEffect { mic.showForPreview(shot.status, shot.partial, shot.notCommand, shot.saved, shot.line) }
          if (shot.form) {
            val state = androidx.compose.runtime.remember { VoiceInputState(mic, isSession = true, toggle = {}) }
            Column(Modifier.padding(top = 24.dp)) {
              VoiceBar(state)
              Box(Modifier.padding(horizontal = 24.dp, vertical = 8.dp)) {
                FormContent(
                  questions,
                  snapshot,
                  FormCallbacks(onAnswer = { _, _, _ -> }),
                  spotlight = "cover",
                  nextUp = "flowering",
                  voiceOn = true,
                )
              }
            }
          } else {
            val hands = androidx.compose.runtime.remember { HandsFreeState(mic) }
            androidx.compose.runtime.LaunchedEffect(Unit) {
              hands.begin(CaptureTemplate("layer", "plots", "Plots", GeometryKind.Point))
              // Starting a session clears its counts, so what the picture shows is set after it.
              mic.showForPreview(shot.status, shot.partial, shot.notCommand, shot.saved, shot.line)
            }
            HandsFreeBar(hands, modifier = Modifier.padding(start = 12.dp, end = 72.dp, top = 120.dp))
          }
        }
      }
    }
  }

  private val shown = mutableStateOf(Triple(shots.getValue("map-listening"), false, 1.0f))
  private var started = false

  private fun take(key: String, dark: Boolean, fontScale: Float = 1.0f, suffix: String = "") {
    if (!started) {
      started = true
      compose.setContent { shown.value.let { (s, d, f) -> key(s, d, f) { Screen(s, d, f) } } }
    }
    shown.value = Triple(shots.getValue(key), dark, fontScale)
    compose.fieldSettle()
    Screenshots.captureScreen("voice-$key-${if (dark) "dark" else "light"}$suffix")
  }

  @Test
  fun everyStateInLightAndDark() {
    for (key in shots.keys) {
      take(key, dark = false)
      take(key, dark = true)
    }
  }

  @Test
  fun theFormAndTheBarAtTheLargestText() {
    take("form-just-set", dark = false, fontScale = 2.0f, suffix = "-large-text")
    take("map-not-a-command", dark = true, fontScale = 2.0f, suffix = "-large-text")
    take("map-saved", dark = false, fontScale = 2.0f, suffix = "-large-text")
  }
}
