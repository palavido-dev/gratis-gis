// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/*
 * The app draws edge to edge, so anything that sits at a screen edge has
 * to ask for the system bars' height instead of guessing a number. These
 * are the two ways to ask: a modifier that pads for the bar, and the bar's
 * height as a Dp for a control that has to sit just below or above it.
 * Never write a literal like `top = 52.dp` to clear the status bar.
 */

/** Pads this element by the status bar's height, so its content clears the clock. */
fun Modifier.statusBarInset(): Modifier = statusBarsPadding()

/** Pads this element by the navigation bar or gesture area's height. */
fun Modifier.navigationBarInset(): Modifier = navigationBarsPadding()

/** The status bar's height, for a control placed below it. */
@Composable
fun statusBarHeight(): Dp = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()

/** The navigation bar's height, for a control placed above it. */
@Composable
fun navigationBarHeight(): Dp = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()

/** The height of [FieldHeader]'s bar (56dp and its hairline), below the status bar. */
private val HEADER_BAR_HEIGHT = 57.dp

/**
 * Where a header's bottom edge sits on a screen that draws edge to edge: the
 * status bar plus the bar. Controls placed under the header start here, so
 * nothing needs a hard-coded offset.
 */
@Composable
fun headerBottom(): Dp = statusBarHeight() + HEADER_BAR_HEIGHT

/**
 * Reports this element's height (in dp) as it changes, and zero when it leaves the screen,
 * so a control that must stay clear of a bottom panel (the map's thumb stack) can lift above it.
 * Put it before any outer padding so the padding counts.
 */
@Composable
fun Modifier.reportHeight(report: (Dp) -> Unit): Modifier {
  val density = androidx.compose.ui.platform.LocalDensity.current
  val current = androidx.compose.runtime.rememberUpdatedState(report)
  androidx.compose.runtime.DisposableEffect(Unit) { onDispose { current.value(0.dp) } }
  return this.onSizeChanged { current.value(with(density) { it.height.toDp() }) }
}
