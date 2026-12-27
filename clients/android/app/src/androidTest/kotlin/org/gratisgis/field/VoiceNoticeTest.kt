// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.Manifest
import android.os.Build
import androidx.compose.foundation.clickable
import androidx.compose.material3.Text
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.compose.ui.Modifier
import org.gratisgis.field.ui.voice.rememberVoiceNoticeAsk
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicInteger

/**
 * Starting hands-free voice asks for the notification permission (Android 13 and up) the first time, and listening
 * starts whatever the answer. After a no the person is not asked again. The permission is NOT granted in advance.
 */
@RunWith(AndroidJUnit4::class)
class VoiceNoticeTest {

  @get:Rule val compose = fieldComposeRule()

  private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
  private val app get() = instrumentation.targetContext
  private val started = AtomicInteger(0)

  @Before
  fun withoutThePermission() {
    assumeTrue(Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
    instrumentation.uiAutomation.revokeRuntimePermission(app.packageName, Manifest.permission.POST_NOTIFICATIONS)
    app.getSharedPreferences("voice_notice", android.content.Context.MODE_PRIVATE).edit().clear().commit()
    started.set(0)
    compose.setContent {
      val ask = rememberVoiceNoticeAsk()
      Text("Start voice", Modifier.clickable { ask { started.incrementAndGet() } })
    }
  }

  private fun answerNo() {
    val deadline = System.currentTimeMillis() + 10_000
    while (System.currentTimeMillis() < deadline) {
      val button = instrumentation.uiAutomation.rootInActiveWindow
        ?.findAccessibilityNodeInfosByViewId("com.android.permissioncontroller:id/permission_deny_button")
        ?.firstOrNull()
      if (button != null) {
        button.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK)
        return
      }
      Thread.sleep(250)
    }
    error("The notification question never appeared")
  }

  private fun waitForStarts(n: Int) {
    val deadline = System.currentTimeMillis() + 10_000
    while (started.get() < n && System.currentTimeMillis() < deadline) Thread.sleep(100)
    assertEquals(n, started.get())
  }

  @Test
  fun theQuestionComesOnceAndListeningStartsAfterANo() {
    compose.onNodeWithText("Start voice").performClick()
    answerNo()
    waitForStarts(1)
    // Second time: no question, listening starts at once.
    compose.onNodeWithText("Start voice").performClick()
    waitForStarts(2)
  }
}
