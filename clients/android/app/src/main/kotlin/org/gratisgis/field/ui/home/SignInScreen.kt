// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.google.zxing.BarcodeFormat
import org.gratisgis.field.R
import org.gratisgis.field.core.design.GratisGISFieldTheme
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.feature.auth.SignInAddress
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
  // The picture is teal in light and dark alike, so the status bar keeps light icons here and gets the phone's style back after.
  val view = LocalView.current
  DisposableEffect(view) {
    val window = (view.context as? android.app.Activity)?.window
    val controller = window?.let { WindowCompat.getInsetsController(it, view) }
    val lightStatus = controller?.isAppearanceLightStatusBars
    val lightNav = controller?.isAppearanceLightNavigationBars
    controller?.isAppearanceLightStatusBars = false
    controller?.isAppearanceLightNavigationBars = false
    onDispose {
      if (lightStatus != null) controller.isAppearanceLightStatusBars = lightStatus
      if (lightNav != null) controller.isAppearanceLightNavigationBars = lightNav
    }
  }
  // Where the person is on this screen: a new install sees one big button; the address is typed after tapping it.
  // Someone who has signed in before sees Continue for the last portal. Both keep the full form one tap away.
  var entering by rememberSaveable { mutableStateOf(false) }
  val last = state.savedPortals.firstOrNull()
  val returning = !state.portalLocked && last != null && !entering && state.pendingLink == null
  val collapsed = !state.portalLocked && last == null && !entering && state.pendingLink == null && state.portalUrl.isBlank()
  GratisGISFieldTheme(darkTheme = true) {
    CompositionLocalProvider(LocalContentColor provides Color.White) {
      BoxWithConstraints(modifier.fillMaxSize().background(EntryTeal).testTag("screen.signin")) {
        val screenHeight = maxHeight
        // On a short phone the picture keeps its place but the logo shrinks and moves up, so every action shows without scrolling.
        val compact = screenHeight < 700.dp
        val logoSize = if (compact) 72.dp else 96.dp
        EntryBackdrop()
        Column(
          Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp),
          horizontalAlignment = Alignment.CenterHorizontally,
          verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
          Spacer(Modifier.height(screenHeight * (if (compact) 0.115f else 0.26f)))
          Box(Modifier.size(logoSize).gpsPulse().shadow(12.dp, RoundedCornerShape(24.dp)).clip(RoundedCornerShape(24.dp)).background(EntryTeal), contentAlignment = Alignment.Center) {
            Image(painterResource(R.drawable.entry_mark), null, Modifier.size(logoSize * 0.71f))
          }
          Spacer(Modifier.height(if (compact) 12.dp else 36.dp))
          if (returning) {
            Text(stringResource(R.string.entry_welcome_back), style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold, color = Color.White, textAlign = TextAlign.Center, modifier = Modifier.semantics { heading() })
            Text(stringResource(R.string.entry_last_portal), style = MaterialTheme.typography.bodyLarge, color = Color.White.copy(alpha = 0.85f), textAlign = TextAlign.Center)
            Text(last!!.url.removePrefix("https://").trimEnd('/'), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, color = Color.White, textAlign = TextAlign.Center, modifier = Modifier.testTag("signin.last_portal"))
          } else {
            val name = stringResource(R.string.app_name)
            Text(
              buildAnnotatedString {
                append(name.substringBefore(' '))
                if (' ' in name) withStyle(SpanStyle(fontWeight = FontWeight.Light)) { append(" " + name.substringAfter(' ')) }
              },
              style = MaterialTheme.typography.headlineMedium,
              fontWeight = FontWeight.Bold,
              color = Color.White,
              textAlign = TextAlign.Center,
              modifier = Modifier.semantics { heading() },
            )
            if (!(compact && !collapsed)) Text(stringResource(R.string.entry_tagline), style = MaterialTheme.typography.bodyLarge, color = Color.White.copy(alpha = 0.85f), textAlign = TextAlign.Center)
          }
          Spacer(Modifier.height(24.dp))
          state.held.forEach { h ->
            Text(stringResource(R.string.held_title, h.portalHost), style = MaterialTheme.typography.titleMedium, modifier = Modifier.testTag("held.title"))
            Text(stringResource(R.string.held_body, h.edits, h.drafts, h.photos), style = MaterialTheme.typography.bodyMedium)
            if (h.clearUnsent) Text(stringResource(R.string.held_will_clear), style = MaterialTheme.typography.bodyMedium)
            EntryPrimary(stringResource(R.string.held_save), onClick = { viewModel.saveHeldRescue(h) }, modifier = Modifier.testTag("held.save"))
            EntrySecondary(stringResource(R.string.held_done), onClick = { viewModel.finishHeld(h) }, modifier = Modifier.testTag("held.done"))
          }
          state.engineError?.let {
            Text(stringResource(R.string.signin_engine_failed, it), color = MaterialTheme.colorScheme.error)
          }
          state.pendingLink?.let { link ->
            // The host is named so a link to a look-alike portal is seen before anyone signs in there.
            Text(stringResource(R.string.link_sign_in_first, java.net.URI(link.portal).host ?: link.portal), style = MaterialTheme.typography.bodyMedium, color = Color.White, textAlign = TextAlign.Center)
          }
          if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
          if (state.portalLocked) {
            // The organization fixes the address: it is shown, not typed.
            Text(
              stringResource(R.string.signin_managed_address, java.net.URI(state.portalUrl).host ?: state.portalUrl),
              style = MaterialTheme.typography.bodyMedium,
              color = Color.White,
              textAlign = TextAlign.Center,
              modifier = Modifier.testTag("signin.managed_address"),
            )
          } else if (!returning && !collapsed) {
            OutlinedTextField(
              value = state.portalUrl.removePrefix("https://"),
              onValueChange = viewModel::setPortalUrl,
              label = { Text(stringResource(R.string.signin_portal_url)) },
              placeholder = { Text("portal.example.org") },
              singleLine = true,
              colors = EntryFieldColors,
              modifier = Modifier.fillMaxWidth().testTag("signin.portal_url"),
            )
          }
          state.portal?.let { Text("${it.name} (${org.gratisgis.field.ui.portalVersionLabel(it.version)})", style = MaterialTheme.typography.bodyMedium, color = Color.White.copy(alpha = 0.85f)) }
          if (returning) {
            EntryPrimary(
              stringResource(R.string.entry_continue),
              onClick = { viewModel.setPortalUrl(last!!.url); viewModel.signIn() },
              enabled = !state.busy,
              modifier = Modifier.testTag("signin.continue"),
            )
            EntrySecondary(stringResource(R.string.entry_other_portal), onClick = { entering = true }, enabled = !state.busy, modifier = Modifier.testTag("signin.other"))
          } else if (collapsed) {
            EntryPrimary(stringResource(R.string.entry_sign_in_portal), onClick = { entering = true }, enabled = !state.busy, modifier = Modifier.testTag("signin.start"))
          } else {
            EntryPrimary(stringResource(R.string.signin_button), onClick = viewModel::signIn, enabled = !state.busy && SignInAddress.normalize(state.portalUrl).isNotEmpty(), modifier = Modifier.testTag("signin.button"))
          }
          if (!state.portalLocked && !returning) {
            EntrySecondary(stringResource(R.string.signin_scan), onClick = { scanning = true }, enabled = !state.busy, modifier = Modifier.testTag("signin.scan"))
          }
          if (returning) {
            TextButton(onClick = { scanning = true }, enabled = !state.busy, modifier = Modifier.testTag("signin.scan")) {
              Text(stringResource(R.string.signin_scan), color = Color.White, fontWeight = FontWeight.SemiBold)
            }
          }
          if (!state.portalLocked && !returning) {
            TextButton(
              onClick = { viewModel.setPortalUrl(DEMO_PORTAL); viewModel.signIn() },
              enabled = !state.busy,
              modifier = Modifier.testTag("signin.demo"),
            ) { Text(stringResource(R.string.entry_try_demo), color = Color.White, fontWeight = FontWeight.SemiBold) }
          }
          // Shown once this phone has seen a portal that requires its identity provider: the way in for the emergency local admin.
          if (state.portal?.auth?.providerOnly != null) {
            TextButton(
              onClick = { viewModel.signIn(local = true) },
              enabled = !state.busy,
              modifier = Modifier.testTag("signin.local"),
            ) { Text(stringResource(R.string.signin_local), color = Color.White) }
          }
          state.error?.let { Text(it, color = Color(0xFFFFB4AB), textAlign = TextAlign.Center) }
          if (state.savedPortals.isNotEmpty() && !state.portalLocked && entering) {
            Text(stringResource(R.string.signin_saved_title), style = MaterialTheme.typography.titleSmall, color = Color.White, modifier = Modifier.padding(top = 12.dp))
            org.gratisgis.field.feature.offline.SavedPortalCards(
              portals = state.savedPortals,
              onPick = { viewModel.setPortalUrl(it.url); viewModel.signIn() },
              onForget = viewModel::forgetPortal,
            )
          }
          Spacer(Modifier.height(24.dp))
        }
        state.confirmIssuer?.let { c ->
          androidx.compose.material3.AlertDialog(
            onDismissRequest = viewModel::cancelSignInConfirm,
            title = { Text(stringResource(R.string.signin_confirm_title)) },
            text = {
              Text(
                if (c.fromLink) {
                  stringResource(R.string.signin_confirm_new_portal, c.portalHost)
                } else {
                  stringResource(R.string.signin_confirm_body, c.portalHost, c.issuerHost) +
                    (c.apiHost?.let { "\n\n" + stringResource(R.string.signin_confirm_api, it) } ?: "")
                },
              )
            },
            confirmButton = {
              TextButton(onClick = viewModel::confirmSignIn, modifier = Modifier.testTag("signin.confirm")) {
                Text(stringResource(R.string.signin_confirm_continue))
              }
            },
            dismissButton = {
              TextButton(onClick = viewModel::cancelSignInConfirm) { Text(stringResource(R.string.dialog_cancel)) }
            },
          )
        }
      }
    }
  }
}

private const val DEMO_PORTAL = "demo.gratisgis.org"

@Composable
private fun EntryPrimary(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
  Button(
    onClick = onClick,
    enabled = enabled,
    shape = MaterialTheme.shapes.small,
    colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = EntryTeal, disabledContainerColor = Color.White.copy(alpha = 0.5f), disabledContentColor = EntryTeal.copy(alpha = 0.6f)),
    modifier = modifier.fillMaxWidth().heightIn(min = Spacing.commitButton),
  ) { Text(text, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center) }
}

@Composable
private fun EntrySecondary(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
  OutlinedButton(
    onClick = onClick,
    enabled = enabled,
    shape = MaterialTheme.shapes.small,
    border = BorderStroke(1.dp, Color.White.copy(alpha = 0.35f)),
    colors = ButtonDefaults.outlinedButtonColors(containerColor = Color.White.copy(alpha = 0.14f), contentColor = Color.White, disabledContentColor = Color.White.copy(alpha = 0.5f)),
    modifier = modifier.fillMaxWidth().heightIn(min = Spacing.commitButton),
  ) { Text(text, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, textAlign = TextAlign.Center) }
}

private val EntryFieldColors
  @Composable get() = OutlinedTextFieldDefaults.colors(
    focusedTextColor = Color.White,
    unfocusedTextColor = Color.White,
    cursorColor = Color.White,
    focusedBorderColor = Color.White,
    unfocusedBorderColor = Color.White.copy(alpha = 0.45f),
    focusedLabelColor = Color.White,
    unfocusedLabelColor = Color.White.copy(alpha = 0.85f),
    focusedPlaceholderColor = Color.White.copy(alpha = 0.6f),
    unfocusedPlaceholderColor = Color.White.copy(alpha = 0.6f),
    focusedContainerColor = Color.White.copy(alpha = 0.14f),
    unfocusedContainerColor = Color.White.copy(alpha = 0.14f),
  )
