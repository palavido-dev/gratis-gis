// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.navigation3.runtime.NavKey
import androidx.navigation3.runtime.entryProvider
import androidx.navigation3.runtime.rememberNavBackStack
import androidx.navigation3.ui.NavDisplay
import androidx.compose.ui.platform.LocalContext
import org.gratisgis.field.BuildConfig
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.R as Design
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.feature.camera.CameraScreen
import org.gratisgis.field.feature.forms.FormPlaceholder
import org.gratisgis.field.feature.map.FeatureDetailsPlaceholder
import org.gratisgis.field.feature.map.MapScreen
import org.gratisgis.field.feature.offline.AccountPlaceholder
import org.gratisgis.field.feature.offline.OfflineAreasPlaceholder
import org.gratisgis.field.feature.outbox.OutboxScreen
import org.gratisgis.field.feature.outbox.observeBadge
import org.gratisgis.field.ui.home.HomeScreen
import org.gratisgis.field.ui.home.HomeViewModel

/**
 * The app shell. Signed out, the sign-in screen (1a) from [HomeScreen].
 * Signed in, a Navigation 3 stack whose root is the tab host.
 */
@Composable
fun FieldApp(viewModel: HomeViewModel) {
  val state by viewModel.state.collectAsStateWithLifecycle()
  if (state.signedInAs == null) {
    HomeScreen(viewModel = viewModel)
    return
  }
  val backStack = rememberNavBackStack(Main)
  val pop: () -> Unit = { if (backStack.size > 1) backStack.removeAt(backStack.lastIndex) }
  val app = LocalContext.current.applicationContext as FieldApplication
  NavDisplay(
    backStack = backStack,
    onBack = pop,
    entryProvider = entryProvider {
      entry<Main> { MainTabs(viewModel = viewModel, open = { backStack.add(it) }) }
      entry<FormDestination> { PushedScreen(pop) { FormPlaceholder() } }
      entry<CameraDestination> { key ->
        PushedScreen(pop) {
          val account = app.accountScope()
          if (account != null) {
            CameraScreen(
              target = key.toTarget(),
              account = account,
              store = app.blobStore,
              results = app.photoResults,
              onDone = pop,
            )
          } else {
            // Not reachable while signed in; keeps the destination's tag either way.
            Box(Modifier.fillMaxSize().testTag("screen.camera"))
          }
        }
      }
      entry<FeatureDetailsDestination> { PushedScreen(pop) { FeatureDetailsPlaceholder() } }
      entry<OfflineAreasDestination> { PushedScreen(pop) { OfflineAreasPlaceholder() } }
      entry<AccountDestination> { PushedScreen(pop) { AccountPlaceholder() } }
    },
  )
}

/** The bottom navigation and the tab's content (design 1b, 1d, 3a). */
@Composable
private fun MainTabs(viewModel: HomeViewModel, open: (NavKey) -> Unit) {
  var tab by rememberSaveable { mutableStateOf(Tab.Collections) }
  val app = LocalContext.current.applicationContext as FieldApplication
  // Rows not yet sent, for the Outbox tab's badge.
  val unsent by remember(app) { app.outboxEnvironment.observeBadge() }.collectAsStateWithLifecycle(initialValue = 0)
  Scaffold(
    bottomBar = {
      NavigationBar {
        Tab.entries.forEach { t ->
          NavigationBarItem(
            selected = tab == t,
            onClick = { tab = t },
            icon = {
              if (t == Tab.Outbox && unsent > 0) {
                BadgedBox(badge = { Badge(Modifier.testTag("badge.outbox")) { Text(unsent.toString()) } }) {
                  Icon(painterResource(t.icon), contentDescription = null)
                }
              } else {
                Icon(painterResource(t.icon), contentDescription = null)
              }
            },
            label = { Text(stringResource(t.label)) },
            modifier = Modifier.testTag(t.testTag),
          )
        }
      }
    },
  ) { inner ->
    val modifier = Modifier.padding(inner)
    when (tab) {
      Tab.Collections -> HomeScreen(
        viewModel = viewModel,
        modifier = modifier,
        onTakePhoto = { target -> open(CameraDestination.from(target)) },
      )
      Tab.Map -> MapTab(viewModel, modifier, open)
      Tab.Outbox -> OutboxScreen(app.outboxEnvironment, modifier)
    }
  }
}

/** The Map tab (design 1d). The developer shortcuts sit under the map in debug builds. */
@Composable
private fun MapTab(viewModel: HomeViewModel, modifier: Modifier, open: (NavKey) -> Unit) {
  val app = LocalContext.current.applicationContext as FieldApplication
  val state by viewModel.state.collectAsStateWithLifecycle()
  val online by app.connectivity.online.collectAsStateWithLifecycle()
  Column(modifier.fillMaxSize()) {
    MapScreen(
      repository = app.mapRepository,
      online = online,
      preferredCollectionId = state.selected?.id,
      // M3 opens the details screen from the identify callback; until
      // then the debug shortcut below is the way to reach it.
      onIdentify = { },
      modifier = Modifier.weight(1f),
    )
    // Developer shortcuts: never in a release build (it would reach
    // the crew). Debug builds, the emulator tests and the CI APK keep them.
    if (BuildConfig.DEBUG) DestinationShortcuts(open)
  }
}

/**
 * Buttons that push each pushed destination, so every one can be
 * reached (and tested) before the screens that really lead there exist.
 * Each brief deletes the button its own flow replaces: M1's add button
 * for the form, M1's identify tap
 * for feature details, and O2's collection menu for offline areas and
 * account. Remove this composable when the list is empty. Shown in debug
 * builds only.
 */
@Composable
private fun DestinationShortcuts(open: (NavKey) -> Unit) {
  // One row under the map, so the map keeps the screen. Debug builds only.
  Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s4), modifier = Modifier.fillMaxWidth()) {
    Shortcut("shortcut.form", Design.string.screen_form) { open(FormDestination) }
    Shortcut("shortcut.feature_details", Design.string.screen_feature_details) { open(FeatureDetailsDestination) }
    Shortcut("shortcut.offline_areas", Design.string.screen_offline_areas) { open(OfflineAreasDestination) }
    Shortcut("shortcut.account", Design.string.screen_account) { open(AccountDestination) }
  }
}

@Composable
private fun RowScope.Shortcut(tag: String, label: Int, onClick: () -> Unit) {
  Button(
    onClick = onClick,
    modifier = Modifier.weight(1f).testTag(tag),
    contentPadding = PaddingValues(horizontal = Spacing.s4),
  ) { Text(stringResource(label), maxLines = 1) }
}

/** A pushed screen with a Back button. Each real screen brings its own top bar later. */
@Composable
private fun PushedScreen(onBack: () -> Unit, content: @Composable () -> Unit) {
  Column(Modifier.fillMaxSize().safeDrawingPadding()) {
    TextButton(onClick = onBack, modifier = Modifier.testTag("nav.back")) {
      Text(stringResource(Design.string.nav_back))
    }
    content()
  }
}
