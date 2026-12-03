// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.Dp

/*
 * The app draws edge to edge, so anything that sits at a screen edge has
 * to ask for the system bars' height instead of guessing a number. These
 * are the two ways to ask: a modifier that pads for the bar, and the bar's
 * height as a Dp for a control that has to sit just below or above it.
 * Never write a literal like `top = 52.dp` to clear the status bar.
 */

/** Call it while composing. Pads this element by the status bar's height, so its content clears the clock. */
@Composable
fun Modifier.statusBarInset(): Modifier = windowInsetsPadding(WindowInsets.statusBars)

/** Pads this element by the navigation bar or gesture area's height. */
@Composable
fun Modifier.navigationBarInset(): Modifier = windowInsetsPadding(WindowInsets.navigationBars)

/** The status bar's height, for a control placed below it. */
@Composable
fun statusBarHeight(): Dp = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()

/** The navigation bar's height, for a control placed above it. */
@Composable
fun navigationBarHeight(): Dp = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
