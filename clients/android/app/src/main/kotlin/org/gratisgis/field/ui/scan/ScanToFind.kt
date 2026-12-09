// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.scan

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.feature.camera.BarcodeScannerScreen

private sealed interface ScanStage {
  data object Scanning : ScanStage

  data class Done(val code: String, val result: LookupResult) : ScanStage
}

/**
 * Scan to find. A full-screen scanner reads a tag, [AssetLookup] looks the code up on the phone, and then:
 * one match opens (the caller zooms to it and shows its details; a collection drawn live is asked of the portal), several are listed to pick from, and none
 * offers to add a new feature with the code already in its barcode question.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ScanToFind(
  app: FieldApplication,
  collectionId: String?,
  onOpen: (AssetHit) -> Unit,
  onAddNew: (code: String) -> Unit,
  onClose: () -> Unit,
) {
  val scope = rememberCoroutineScope()
  var stage by remember { mutableStateOf<ScanStage>(ScanStage.Scanning) }
  var looking by remember { mutableStateOf(false) }
  when (val s = stage) {
    ScanStage.Scanning -> Surface(Modifier.fillMaxSize().safeDrawingPadding(), color = MaterialTheme.colorScheme.background) {
      BarcodeScannerScreen(
        onResult = { code ->
          if (looking) return@BarcodeScannerScreen
          looking = true
          scope.launch {
            val result = collectionId?.let { AssetLookup.find(app, it, code) } ?: LookupResult.NotDownloaded
            looking = false
            val one = (result as? LookupResult.Found)?.hits?.singleOrNull()
            if (one != null) {
              onClose()
              onOpen(one)
            } else {
              stage = ScanStage.Done(code, result)
            }
          }
        },
        onCancel = onClose,
      )
    }
    is ScanStage.Done -> when (val r = s.result) {
      is LookupResult.Found -> ModalBottomSheet(onDismissRequest = onClose, containerColor = Contour.colors.surface1) {
        Column(Modifier.padding(bottom = Spacing.s16).testTag("scan.matches")) {
          Text(
            stringResource(R.string.scan_several, s.code),
            style = MaterialTheme.typography.titleLarge,
            modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
          )
          LazyColumn {
            items(r.hits, key = { "${it.dataLayerId}/${it.layerKey}/${it.globalId}" }) { hit ->
              Column(
                Modifier
                  .fillMaxWidth()
                  .heightIn(min = 56.dp)
                  .clickable(role = Role.Button) { onClose(); onOpen(hit) }
                  .padding(horizontal = Spacing.gutter, vertical = Spacing.s8)
                  .testTag("scan.match"),
              ) {
                Text(hit.title, style = MaterialTheme.typography.bodyLarge)
                Text(hit.layerLabel, style = MaterialTheme.typography.bodySmall)
              }
            }
          }
        }
      }
      LookupResult.NotFound -> AlertDialog(
        onDismissRequest = onClose,
        title = { Text(stringResource(R.string.scan_none_title)) },
        text = { Text(stringResource(R.string.scan_none_body, s.code), modifier = Modifier.testTag("scan.none")) },
        confirmButton = {
          TextButton(onClick = { onClose(); onAddNew(s.code) }, modifier = Modifier.testTag("scan.add")) {
            Text(stringResource(R.string.scan_add_new))
          }
        },
        dismissButton = {
          Column {
            TextButton(onClick = { stage = ScanStage.Scanning }, modifier = Modifier.testTag("scan.again")) {
              Text(stringResource(R.string.scan_again))
            }
            TextButton(onClick = onClose) { Text(stringResource(R.string.scan_close)) }
          }
        },
      )
      LookupResult.Unavailable -> AlertDialog(
        onDismissRequest = onClose,
        title = { Text(stringResource(R.string.scan_unavailable_title)) },
        text = { Text(stringResource(R.string.scan_unavailable_body), modifier = Modifier.testTag("scan.unavailable")) },
        confirmButton = { TextButton(onClick = { stage = ScanStage.Scanning }) { Text(stringResource(R.string.scan_again)) } },
        dismissButton = { TextButton(onClick = onClose) { Text(stringResource(R.string.scan_close)) } },
      )
      LookupResult.NotDownloaded -> AlertDialog(
        onDismissRequest = onClose,
        title = { Text(stringResource(R.string.scan_not_downloaded_title)) },
        text = { Text(stringResource(R.string.scan_not_downloaded_body), modifier = Modifier.testTag("scan.not_downloaded")) },
        confirmButton = { TextButton(onClick = onClose) { Text(stringResource(R.string.scan_close)) } },
      )
    }
  }
}
