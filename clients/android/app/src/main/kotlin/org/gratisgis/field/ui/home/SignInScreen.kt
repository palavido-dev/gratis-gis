// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.R

/** Screen `1a`: the portal address and the button that opens the browser to sign in. */
@Composable
fun SignInScreen(viewModel: HomeViewModel, modifier: Modifier = Modifier) {
  val state by viewModel.state.collectAsStateWithLifecycle()
  Column(
    modifier = modifier.fillMaxSize().safeDrawingPadding().padding(24.dp).verticalScroll(rememberScrollState()).testTag("screen.signin"),
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineMedium)
    state.engineError?.let {
      Text(stringResource(R.string.signin_engine_failed, it), color = MaterialTheme.colorScheme.error)
    }
    state.pendingLink?.let { link ->
      // The host is named so a link to a look-alike portal is seen before anyone signs in there.
      Text(stringResource(R.string.link_sign_in_first, java.net.URI(link.portal).host ?: link.portal), style = MaterialTheme.typography.bodyMedium)
    }
    if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    OutlinedTextField(
      value = state.portalUrl,
      onValueChange = viewModel::setPortalUrl,
      label = { Text(stringResource(R.string.signin_portal_url)) },
      singleLine = true,
      modifier = Modifier.fillMaxWidth().testTag("signin.portal_url"),
    )
    state.portal?.let { Text("${it.name} (v${it.version})", style = MaterialTheme.typography.bodyMedium) }
    Button(onClick = viewModel::signIn, enabled = !state.busy, modifier = Modifier.testTag("signin.button")) {
      Text(stringResource(R.string.signin_button))
    }
    state.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    if (state.savedPortals.isNotEmpty()) {
      Text(stringResource(R.string.signin_saved_title), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 12.dp))
      org.gratisgis.field.feature.offline.SavedPortalCards(
        portals = state.savedPortals,
        onPick = { viewModel.setPortalUrl(it.url); viewModel.signIn() },
        onForget = viewModel::forgetPortal,
      )
    }
  }
}
