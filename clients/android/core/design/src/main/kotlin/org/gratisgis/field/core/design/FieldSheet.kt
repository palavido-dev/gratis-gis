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
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.exclude
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** Where a [FieldSheet] rests: the lower snap point or the taller one for a long form. */
enum class SheetSnap { Half, Full }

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
 * Place it as the last child of a Box that holds the map. Heights are a
 * share of the space above the keyboard, so with the keyboard open the
 * sheet shrinks instead of covering the whole map, and the tall snap point
 * never rises under the status bar or camera cutout. It clears the gesture
 * bar. The caller owns the back button (a dirty form asks before closing).
 *
 * [halfFraction] and [fullFraction] are the two snap heights. The form uses
 * the defaults; the Add feature list uses 0.75 and 0.92, as in the PWA.
 *
 * [onCoveredHeightChange] reports how much of the screen the sheet and
 * keyboard cover so the map can keep the pin in the visible part. It reports
 * zero when the sheet leaves the screen, so the map is not left padded.
 *
 * [stateDescription] is read aloud on the handle ("Half height") so a
 * screen reader user knows what the next tap does. Pass translated text.
 */
@Composable
fun FieldSheet(
  snap: SheetSnap,
  onSnapChange: (SheetSnap) -> Unit,
  handleDescription: String,
  modifier: Modifier = Modifier,
  halfFraction: Float = 0.5f,
  fullFraction: Float = 0.95f,
  stateDescription: String? = null,
  onCoveredHeightChange: (Dp) -> Unit = {},
  /** A test tag for the handle, so a test can tap it to change the height. */
  handleTag: String? = null,
  content: @Composable ColumnScope.() -> Unit,
) {
  BoxWithConstraints(modifier.fillMaxSize()) {
    // The navigation bar is the host's to clear (MapTab pads for it), and the keyboard's inset includes it,
    // so it is left out here or it would be taken off the sheet's room twice while the keyboard is up.
    val ime = WindowInsets.ime.exclude(WindowInsets.navigationBars).asPaddingValues().calculateBottomPadding()
    val available = (maxHeight - ime).coerceAtLeast(0.dp)
    val fraction = if (snap == SheetSnap.Half) halfFraction else fullFraction
    val ceiling = (available - statusBarHeight() - SHEET_TOP_GAP).coerceAtLeast(0.dp)
    val height by animateDpAsState(minOf(available * fraction, ceiling), label = "sheet height")
    val report by rememberUpdatedState(onCoveredHeightChange)
    SideEffect { report(height + ime) }
    DisposableEffect(Unit) { onDispose { report(0.dp) } }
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
        SheetHandle(snap, onSnapChange, handleDescription, stateDescription, handleTag)
        content()
      }
    }
  }
}

@Composable
private fun SheetHandle(
  snap: SheetSnap,
  onSnapChange: (SheetSnap) -> Unit,
  description: String,
  state: String?,
  tag: String? = null,
) {
  val c = Contour.colors
  val thresholdPx = with(LocalDensity.current) { DRAG_THRESHOLD.toPx() }
  var travelled by remember { mutableFloatStateOf(0f) }
  val drag = rememberDraggableState { travelled += it }
  Box(
    modifier = Modifier
      .fillMaxWidth()
      .heightIn(min = Spacing.touchTarget)
      .then(if (tag != null) Modifier.testTag(tag) else Modifier)
      .semantics {
        contentDescription = description
        if (state != null) stateDescription = state
      }
      .draggable(
        state = drag,
        orientation = Orientation.Vertical,
        onDragStarted = { travelled = 0f },
        onDragStopped = { velocity ->
          // A quick flick or a long enough drag moves to the other snap point.
          if (travelled < -thresholdPx || velocity < -FLICK_PX_PER_S) onSnapChange(SheetSnap.Full)
          if (travelled > thresholdPx || velocity > FLICK_PX_PER_S) onSnapChange(SheetSnap.Half)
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

/** How far a drag must travel before it moves the sheet to the other snap point. */
private val DRAG_THRESHOLD = 16.dp

/** A flick faster than this moves the sheet whatever the distance. */
private const val FLICK_PX_PER_S = 1500f

/** Space kept between the tall sheet and the status bar. */
private val SHEET_TOP_GAP = 8.dp
