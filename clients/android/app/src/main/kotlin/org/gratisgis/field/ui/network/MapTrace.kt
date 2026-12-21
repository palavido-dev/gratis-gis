// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.IconButton
import androidx.compose.material3.Surface
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.FieldIcon
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.feature.map.MapController

/** What loading one network onto the phone looks like. */
private sealed interface LoadUi {
  data object Loading : LoadUi
  data class Ready(val info: NetworkInfo, val fromCopy: Boolean, val timings: LoadTimings? = null) : LoadUi
  data class TooLarge(val limit: Int) : LoadUi
  data object Unavailable : LoadUi
  data object NoAccess : LoadUi
  data object SignIn : LoadUi
}

/**
 * The trace tool on a collection's map: a panel across the bottom. It loads the copy of the network saved on the
 * phone straight away when there is one, then checks for a newer version, so a crew with no signal can still work.
 * Once loaded, a tap on the map traces there and the answer shows in the panel.
 */
@Composable
fun MapTracePanel(
  app: FieldApplication,
  networkId: String,
  controller: MapController,
  onClose: () -> Unit,
  modifier: Modifier = Modifier,
  record: RecordLink? = null,
  /** True while something else owns the bottom of the map: the panel takes no room and shows nothing, yet keeps its answer. */
  hidden: Boolean = false,
) {
  var attempt by remember { mutableIntStateOf(0) }
  val ui by produceState<LoadUi>(LoadUi.Loading, networkId, attempt) {
    value = LoadUi.Loading
    try {
      val loader = app.networks.loader()
      loader.loadFromCopy(networkId)?.let { value = LoadUi.Ready(it.info, fromCopy = true) }
      value = when (val r = loader.refresh(networkId)) {
        is NetworkLoad.Ready -> LoadUi.Ready(r.info, r.fromCache, loader.timings)
        is NetworkLoad.TooLarge -> LoadUi.TooLarge(r.limit)
        NetworkLoad.Unavailable -> LoadUi.Unavailable
        NetworkLoad.NoAccess -> LoadUi.NoAccess
        NetworkLoad.SignIn -> LoadUi.SignIn
      }
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (e: Exception) {
      if (value !is LoadUi.Ready) value = LoadUi.Unavailable
    }
  }
  Surface(
    modifier
      .layout { measurable, constraints ->
        val placeable = measurable.measure(constraints)
        layout(placeable.width, if (hidden) 0 else placeable.height) { if (!hidden) placeable.placeRelative(0, 0) }
      }
      .fillMaxWidth()
      .testTag("network.panel"),
    color = MaterialTheme.colorScheme.surface,
    shape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp),
    shadowElevation = 8.dp,
  ) {
    Column {
      Row(
        Modifier.fillMaxWidth().padding(start = Spacing.gutter),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(stringResource(R.string.more_trace), style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
        IconButton(onClick = onClose, modifier = Modifier.testTag("network.close")) {
          FieldIcon(FieldIcons.close, stringResource(R.string.details_close))
        }
      }
      val ready = ui as? LoadUi.Ready
      if (ready != null) {
        val context = androidx.compose.ui.platform.LocalContext.current
        val prefs = remember { context.getSharedPreferences("developer", android.content.Context.MODE_PRIVATE) }
        var showTimings by remember { mutableStateOf(prefs.getBoolean("loadTimings", false)) }
        NetworkTraceBody(
          app, networkId, ready.info, reloadKey = ready.fromCopy, controller = controller, record = record, hidden = hidden,
          onHintLongPress = {
            showTimings = !showTimings
            prefs.edit().putBoolean("loadTimings", showTimings).apply()
          },
        )
        // Where the load's time went, for the developer only: a long press on the hint turns it on or off.
        ready.timings?.takeIf { showTimings }?.let { t ->
          fun secs(ms: Long) = String.format(java.util.Locale.getDefault(), "%.1f", ms / 1000.0)
          Text(
            stringResource(R.string.network_timings, secs(t.downloadMs), secs(t.readMs), secs(t.addMs), secs(t.buildMs)),
            style = MaterialTheme.typography.bodySmall,
            color = Contour.colors.muted,
            modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s4).testTag("network.timings"),
          )
        }
      } else {
        Column(Modifier.padding(Spacing.gutter), verticalArrangement = Arrangement.spacedBy(Spacing.s12)) {
          when (val s = ui) {
            LoadUi.Loading -> Loading(Modifier)
            is LoadUi.Ready -> Unit
            is LoadUi.TooLarge -> Text(
              stringResource(R.string.network_too_large, java.text.NumberFormat.getIntegerInstance().format(s.limit)),
              style = MaterialTheme.typography.bodyLarge,
              modifier = Modifier.testTag("network.tooLarge"),
            )
            LoadUi.SignIn -> Text(
              stringResource(R.string.network_sign_in),
              style = MaterialTheme.typography.bodyLarge,
              modifier = Modifier.testTag("network.signIn"),
            )
            LoadUi.NoAccess -> Text(
              stringResource(R.string.network_no_access),
              style = MaterialTheme.typography.bodyLarge,
              modifier = Modifier.testTag("network.noAccess"),
            )
            LoadUi.Unavailable -> {
              Text(stringResource(R.string.network_unavailable), style = MaterialTheme.typography.bodyLarge, modifier = Modifier.testTag("network.unavailable"))
              Button(onClick = { attempt += 1 }, modifier = Modifier.testTag("network.retry")) { Text(stringResource(R.string.network_retry)) }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun Loading(modifier: Modifier) {
  Row(modifier.padding(Spacing.gutter), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s12)) {
    CircularProgressIndicator(Modifier.padding(0.dp))
    Text(stringResource(R.string.network_loading), style = MaterialTheme.typography.bodyLarge)
  }
}
