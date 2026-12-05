// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Context
import android.view.accessibility.AccessibilityManager
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext

/**
 * Whether a screen reader or another accessibility service (TalkBack, Switch Access) is on. Most
 * people zoom by pinch, but pinching is not possible with those, so the map shows + and - buttons
 * when this is true. It follows the setting while the app is open.
 */
@Composable
fun rememberAssistiveTechOn(): Boolean {
  val context = LocalContext.current
  val manager = remember { context.getSystemService(Context.ACCESSIBILITY_SERVICE) as? AccessibilityManager }
  var on by remember { mutableStateOf(manager.assistiveTechOn()) }
  DisposableEffect(manager) {
    val services = AccessibilityManager.AccessibilityStateChangeListener { on = manager.assistiveTechOn() }
    val touch = AccessibilityManager.TouchExplorationStateChangeListener { on = manager.assistiveTechOn() }
    manager?.addAccessibilityStateChangeListener(services)
    manager?.addTouchExplorationStateChangeListener(touch)
    on = manager.assistiveTechOn()
    onDispose {
      manager?.removeAccessibilityStateChangeListener(services)
      manager?.removeTouchExplorationStateChangeListener(touch)
    }
  }
  return on
}

/**
 * Not plain [AccessibilityManager.isEnabled]: password managers, launchers and automation apps also
 * register accessibility services, and they would show the buttons on ordinary phones. So this is
 * touch exploration (TalkBack), a service that speaks or draws braille, or Switch Access / Voice Access.
 */
private fun AccessibilityManager?.assistiveTechOn(): Boolean {
  if (this == null) return false
  if (isTouchExplorationEnabled) return true
  val spokenOrBraille = AccessibilityServiceInfo.FEEDBACK_SPOKEN or AccessibilityServiceInfo.FEEDBACK_BRAILLE
  return getEnabledAccessibilityServiceList(AccessibilityServiceInfo.FEEDBACK_ALL_MASK).any { info ->
    info.feedbackType and spokenOrBraille != 0 ||
      info.id.contains("switchaccess", ignoreCase = true) ||
      info.id.contains("voiceaccess", ignoreCase = true)
  }
}
