// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.animation.core.animateDpAsState
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.draggable
import androidx.compose.foundation.gestures.rememberDraggableState
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Where a [FieldSheet] rests: about half the screen, or nearly all of it for a long form. */
enum class SheetSnap(val fraction: Float) {
  Half(0.5f),
  Full(0.95f),
}

/**
 * The bottom sheet every field surface sits in (the PWA's `field-sheet.tsx`):
 * the add-feature list, the collect form, feature details.
 *
 * It is deliberately **not modal**. The map behind it stays live, so the
 * collector can keep panning and moving the pin while the form is open, and
 * nothing dims. Everything outside the sheet's own surface passes touches
 * through to the map. It also cannot be flicked away: dragging the handle
 * only moves between the two snap points, so a downward swipe cannot throw
 * away a half-filled form. The handle is also a 48dp button that toggles
 * between them, for anyone who cannot drag.
 *
 * Place it as the last child of a Box that holds the map. It lifts above
 * the keyboard and clears the gesture bar. The caller owns the back
 * button (a dirty form asks before closing).
 *
 * [onCoveredHeightChange] reports how much of the screen the sheet covers
 * so the map can keep the pin in the visible part.
 */
@Composable
fun FieldSheet(
  snap: SheetSnap,
  onSnapChange: (SheetSnap) -> Unit,
  handleDescription: String,
  modifier: Modifier = Modifier,
  onCoveredHeightChange: (Dp) -> Unit = {},
  content: @Composable ColumnScope.() -> Unit,
) {
  BoxWithConstraints(modifier.fillMaxSize()) {
    val height by animateDpAsState(maxHeight * snap.fraction, label = "sheet height")
    LaunchedEffect(height) { onCoveredHeightChange(height) }
    val c = Contour.colors
    Surface(
      modifier = Modifier.align(Alignment.BottomCenter).imePadding().fillMaxWidth().height(height),
      shape = MaterialTheme.shapes.extraLarge,
      color = c.surface1,
      contentColor = c.ink,
      border = BorderStroke(1.dp, c.border),
      shadowElevation = 8.dp,
    ) {
      Column(Modifier.navigationBarInset()) {
        SheetHandle(snap, onSnapChange, handleDescription)
        content()
      }
    }
  }
}

@Composable
private fun SheetHandle(snap: SheetSnap, onSnapChange: (SheetSnap) -> Unit, description: String) {
  val c = Contour.colors
  var travelled by remember { mutableFloatStateOf(0f) }
  val drag = rememberDraggableState { travelled += it }
  Box(
    modifier = Modifier
      .fillMaxWidth()
      .heightIn(min = Spacing.touchTarget)
      .semantics { contentDescription = description }
      .draggable(
        state = drag,
        orientation = Orientation.Vertical,
        onDragStarted = { travelled = 0f },
        onDragStopped = {
          if (travelled < -DRAG_THRESHOLD_PX) onSnapChange(SheetSnap.Full)
          if (travelled > DRAG_THRESHOLD_PX) onSnapChange(SheetSnap.Half)
        },
      )
      .clickable(role = Role.Button) {
        onSnapChange(if (snap == SheetSnap.Half) SheetSnap.Full else SheetSnap.Half)
      },
    contentAlignment = Alignment.Center,
  ) {
    Box(Modifier.size(width = 40.dp, height = 5.dp).background(c.muted.copy(alpha = 0.5f), CircleShape))
  }
}

/** How far a drag must travel, in pixels, before it moves the sheet to the other snap point. */
private const val DRAG_THRESHOLD_PX = 40f
