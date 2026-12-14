// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.R
import org.gratisgis.field.feature.capture.Reticle
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapController
import org.gratisgis.field.feature.map.MapScreen

/**
 * A map over the form for a Location question: it opens on the current answer or the receiver's fix, the person moves
 * it until the cross is on the spot, and "Use this spot" takes the middle of the map. The basemap is the collection's own
 * (cached for offline use when it was downloaded). The point is hand-placed, so it carries no GPS fix, as with typed
 * coordinates. Same layout on iOS.
 */
@Composable
internal fun PickOnMapScreen(
  viewModel: FormCaptureViewModel,
  questionKey: String,
  onPicked: (lat: Double, lon: Double) -> Unit,
  onCancel: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val controller = remember { MapController() }
  val online by viewModel.online.collectAsStateWithLifecycle()
  val framed by controller.framedFor.collectAsStateWithLifecycle()
  val center by controller.cameraCenter.collectAsStateWithLifecycle()
  val start = remember(questionKey) { viewModel.pickerStart(questionKey) }
  // Once the map has framed the collection, move over where the answer or the fix is.
  LaunchedEffect(framed) {
    if (framed != null && start != null) controller.centerOn(LatLon(start.first, start.second), controller.focusZoom(17.0))
  }
  Box(modifier.fillMaxSize().testTag("form.pickmap")) {
    MapScreen(
      repository = viewModel.mapRepository,
      online = online,
      preferredCollectionId = viewModel.mapCollectionId,
      controller = controller,
      onLocate = { viewModel.currentLocation()?.let { controller.centerOn(LatLon(it.first, it.second), controller.focusZoom(18.0)) } },
      onBack = onCancel,
      bottomObstruction = 132.dp,
      rememberCamera = false,
      modifier = Modifier.fillMaxSize(),
    )
    Reticle(Modifier.align(Alignment.Center))
    Surface(
      modifier = Modifier.align(Alignment.BottomCenter).fillMaxWidth(),
      color = MaterialTheme.colorScheme.surface,
      tonalElevation = 3.dp,
    ) {
      Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(stringResource(R.string.pick_map_hint), style = MaterialTheme.typography.bodyMedium)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          OutlinedButton(onClick = onCancel, modifier = Modifier.weight(1f).testTag("form.pickmap.cancel")) {
            Text(stringResource(android.R.string.cancel))
          }
          Button(
            onClick = { center?.let { onPicked(it.lat, it.lon) } },
            enabled = center != null,
            modifier = Modifier.weight(1f).testTag("form.pickmap.use"),
          ) { Text(stringResource(R.string.pick_map_use)) }
        }
      }
    }
  }
}
