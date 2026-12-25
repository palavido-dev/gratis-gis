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
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.google.zxing.BarcodeFormat
import org.gratisgis.field.R
import org.gratisgis.field.feature.camera.BarcodeScannerScreen

/** Screen `1a`: the portal address and the button that opens the browser to sign in. */
@Composable
fun SignInScreen(viewModel: HomeViewModel, modifier: Modifier = Modifier) {
  val state by viewModel.state.collectAsStateWithLifecycle()
  var scanning by remember { mutableStateOf(false) }
  if (scanning) {
    // A collection QR code from the portal (#1815): it carries the portal and the collection.
    BarcodeScannerScreen(
      onResult = { code ->
        scanning = false
        viewModel.acceptScannedLink(code)
      },
      onCancel = { scanning = false },
      formats = setOf(BarcodeFormat.QR_CODE),
    )
    return
  }
  Column(
    modifier = modifier.fillMaxSize().safeDrawingPadding().padding(24.dp).verticalScroll(rememberScrollState()).testTag("screen.signin"),
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    Text(stringResource(R.string.app_name), style = MaterialTheme.typography.headlineMedium)
    state.held.forEach { h ->
      Text(stringResource(R.string.held_title, h.portalHost), style = MaterialTheme.typography.titleMedium, modifier = Modifier.testTag("held.title"))
      Text(stringResource(R.string.held_body, h.edits, h.drafts, h.photos), style = MaterialTheme.typography.bodyMedium)
      if (h.clearUnsent) Text(stringResource(R.string.held_will_clear), style = MaterialTheme.typography.bodyMedium)
      Button(onClick = { viewModel.saveHeldRescue(h) }, modifier = Modifier.testTag("held.save")) { Text(stringResource(R.string.held_save)) }
      OutlinedButton(onClick = { viewModel.finishHeld(h) }, modifier = Modifier.testTag("held.done")) { Text(stringResource(R.string.held_done)) }
    }
    state.engineError?.let {
      Text(stringResource(R.string.signin_engine_failed, it), color = MaterialTheme.colorScheme.error)
    }
    state.pendingLink?.let { link ->
      // The host is named so a link to a look-alike portal is seen before anyone signs in there.
      Text(stringResource(R.string.link_sign_in_first, java.net.URI(link.portal).host ?: link.portal), style = MaterialTheme.typography.bodyMedium)
    }
    if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    if (state.portalLocked) {
      // The organization fixes the address: it is shown, not typed.
      Text(
        stringResource(R.string.signin_managed_address, java.net.URI(state.portalUrl).host ?: state.portalUrl),
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.testTag("signin.managed_address"),
      )
    } else {
      OutlinedTextField(
        value = state.portalUrl,
        onValueChange = viewModel::setPortalUrl,
        label = { Text(stringResource(R.string.signin_portal_url)) },
        singleLine = true,
        modifier = Modifier.fillMaxWidth().testTag("signin.portal_url"),
      )
    }
    state.portal?.let { Text("${it.name} (v${it.version})", style = MaterialTheme.typography.bodyMedium) }
    Button(onClick = viewModel::signIn, enabled = !state.busy, modifier = Modifier.testTag("signin.button")) {
      Text(stringResource(R.string.signin_button))
    }
    if (!state.portalLocked) OutlinedButton(onClick = { scanning = true }, enabled = !state.busy, modifier = Modifier.testTag("signin.scan")) {
      Text(stringResource(R.string.signin_scan))
    }
    // Shown once this phone has seen a portal that requires its identity provider: the way in for the emergency local admin.
    if (state.portal?.auth?.providerOnly != null) {
      androidx.compose.material3.TextButton(
        onClick = { viewModel.signIn(local = true) },
        enabled = !state.busy,
        modifier = Modifier.testTag("signin.local"),
      ) { Text(stringResource(R.string.signin_local)) }
    }
    state.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    state.confirmIssuer?.let { c ->
      androidx.compose.material3.AlertDialog(
        onDismissRequest = viewModel::cancelSignInConfirm,
        title = { Text(stringResource(R.string.signin_confirm_title)) },
        text = {
          Text(
            stringResource(R.string.signin_confirm_body, c.portalHost, c.issuerHost) +
              (c.apiHost?.let { "\n\n" + stringResource(R.string.signin_confirm_api, it) } ?: ""),
          )
        },
        confirmButton = {
          androidx.compose.material3.TextButton(onClick = viewModel::confirmSignIn, modifier = Modifier.testTag("signin.confirm")) {
            Text(stringResource(R.string.signin_confirm_continue))
          }
        },
        dismissButton = {
          androidx.compose.material3.TextButton(onClick = viewModel::cancelSignInConfirm) { Text(stringResource(R.string.dialog_cancel)) }
        },
      )
    }
    if (state.savedPortals.isNotEmpty() && !state.portalLocked) {
      Text(stringResource(R.string.signin_saved_title), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 12.dp))
      org.gratisgis.field.feature.offline.SavedPortalCards(
        portals = state.savedPortals,
        onPick = { viewModel.setPortalUrl(it.url); viewModel.signIn() },
        onForget = viewModel::forgetPortal,
      )
    }
  }
}
