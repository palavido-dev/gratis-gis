// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.tap

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.ui.Alignment
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R

/** A button color the owner picked (`#rrggbb`), or null for the app's accent. */
private fun parseColor(hex: String?): Color? = hex?.let {
  runCatching { Color(android.graphics.Color.parseColor(it)) }.getOrNull()
}

/** Black or white, whichever reads better on [bg]. */
private fun onColor(bg: Color): Color =
  if (0.299f * bg.red + 0.587f * bg.green + 0.114f * bg.blue > 0.6f) Color.Black else Color.White

/**
 * Tap mode: the owner's tap buttons as big buttons, a status line, and the records just made. One tap saves
 * one point at the current GPS fix with the button's presets. The phone's position stays on while this is open.
 */
@Composable
fun TapScreen(app: FieldApplication, viewModel: TapViewModel, modifier: Modifier = Modifier) {
  val s by viewModel.state.collectAsStateWithLifecycle()
  val gps by app.locationSource.state.collectAsStateWithLifecycle()
  DisposableEffect(Unit) {
    val hold = app.locationSource.hold()
    onDispose { hold.close() }
  }
  val fix = gps.fix
  Column(modifier.fillMaxSize().padding(12.dp).testTag("tap.screen"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text(
      text = when {
        fix == null -> stringResource(R.string.tap_waiting_for_fix)
        fix.accuracyM != null -> stringResource(R.string.tap_fix_accuracy, fix.accuracyM!!.toInt())
        else -> stringResource(R.string.tap_fix_ready)
      },
      style = MaterialTheme.typography.labelLarge,
      modifier = Modifier.testTag("tap.fix"),
    )
    s.message?.let {
      Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("tap.message"))
    }
    s.confirming?.let { c ->
      Column(
        Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant).padding(12.dp).testTag("tap.confirm"),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        Text(stringResource(R.string.tap_confirm_title, c.label), style = MaterialTheme.typography.titleMedium)
        c.accuracyM?.let { Text(stringResource(R.string.tap_fix_accuracy, it.toInt()), style = MaterialTheme.typography.bodyMedium) }
        if (c.belowRequirement) Text(stringResource(R.string.tap_recent_flagged), color = MaterialTheme.colorScheme.error)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          Button(onClick = { viewModel.confirmSave() }, enabled = !s.busy, modifier = Modifier.testTag("tap.confirm.save")) {
            Text(stringResource(R.string.tap_confirm_save))
          }
          androidx.compose.material3.OutlinedButton(onClick = { viewModel.confirmDiscard() }, modifier = Modifier.testTag("tap.confirm.discard")) {
            Text(stringResource(R.string.tap_confirm_discard))
          }
        }
      }
    }
    if (s.loaded && s.buttons.isEmpty()) {
      Text(stringResource(R.string.tap_no_buttons), modifier = Modifier.testTag("tap.empty"))
    }
    LazyColumn(
      modifier = Modifier.weight(1f).fillMaxWidth(),
      verticalArrangement = Arrangement.spacedBy(10.dp),
      contentPadding = PaddingValues(bottom = 8.dp),
    ) {
      items(s.buttons, key = { it.id }) { b ->
        val bg = parseColor(b.color) ?: MaterialTheme.colorScheme.primary
        Button(
          onClick = { viewModel.tap(b) },
          enabled = !s.busy && s.confirming == null && b.id !in s.noAdd,
          colors = ButtonDefaults.buttonColors(containerColor = bg, contentColor = onColor(bg)),
          modifier = Modifier.fillMaxWidth().heightIn(min = if (b.large) 144.dp else 72.dp).testTag("tap.button.${b.id}"),
        ) {
          Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(b.label, style = MaterialTheme.typography.headlineSmall)
            if (b.id in s.noAdd) Text(stringResource(R.string.tap_no_add), style = MaterialTheme.typography.bodySmall)
          }
        }
      }
    }
    if (s.recent.isNotEmpty()) {
      Text(stringResource(R.string.tap_recent), style = MaterialTheme.typography.labelLarge)
      Column(Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceVariant).padding(8.dp).testTag("tap.recent")) {
        for (c in s.recent.take(4)) {
          Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(c.label)
            Text(
              c.accuracyM?.let { stringResource(R.string.tap_recent_accuracy, it.toInt()) }.orEmpty() +
                if (c.belowRequirement) " " + stringResource(R.string.tap_recent_flagged) else "",
              style = MaterialTheme.typography.bodySmall,
            )
          }
        }
      }
    }
  }
}
