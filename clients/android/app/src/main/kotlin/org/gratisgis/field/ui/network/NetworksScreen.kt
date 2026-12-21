// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.Spacing

/** The utility networks this person can open. */
@Composable
fun NetworksScreen(
  app: FieldApplication,
  onOpen: (id: String, title: String) -> Unit,
  modifier: Modifier = Modifier,
) {
  val listing by produceState<NetworkHost.Listing?>(null) { value = app.networks.list() }
  val shown = listing
  when {
    shown == null -> Loading(modifier)
    shown.entries.isEmpty() -> Text(
      stringResource(if (shown.fromPhone) R.string.networks_cant_reach else R.string.networks_empty),
      style = MaterialTheme.typography.bodyLarge,
      modifier = modifier.padding(Spacing.gutter).testTag("networks.empty"),
    )
    else -> LazyColumn(modifier.fillMaxSize().testTag("networks.list")) {
      if (shown.fromPhone) {
        item(key = "from-phone") {
          Text(
            stringResource(R.string.networks_from_phone),
            style = MaterialTheme.typography.bodyMedium,
            color = Contour.colors.muted,
            modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
          )
        }
      }
      items(shown.entries, key = { it.id }) { entry ->
        val saved = remember(entry.id) { app.networks.hasCopy(entry.id) }
        Row(
          Modifier
            .fillMaxWidth()
            .heightIn(min = 64.dp)
            .clickable(role = Role.Button) { onOpen(entry.id, entry.title) }
            .padding(horizontal = Spacing.gutter, vertical = Spacing.s8)
            .testTag("networks.row.${entry.id}"),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(Spacing.s12),
        ) {
          Column(Modifier.weight(1f)) {
            Text(entry.title, style = MaterialTheme.typography.bodyLarge)
            if (saved) {
              Text(stringResource(R.string.networks_saved), style = MaterialTheme.typography.bodyMedium, color = Contour.colors.muted)
            }
          }
        }
      }
    }
  }
}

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
 * One network. It loads the copy saved on the phone straight away when there is one, then checks for a newer
 * version, so a crew with no signal can still work. The trace itself comes with the map.
 */
@Composable
fun NetworkScreen(app: FieldApplication, networkId: String, modifier: Modifier = Modifier, record: RecordLink? = null) {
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
  val ready = ui as? LoadUi.Ready
  if (ready != null) {
    Column(modifier.fillMaxSize()) {
      val context = androidx.compose.ui.platform.LocalContext.current
      val prefs = remember { context.getSharedPreferences("developer", android.content.Context.MODE_PRIVATE) }
      var showTimings by remember { mutableStateOf(prefs.getBoolean("loadTimings", false)) }
      NetworkTraceScreen(
        app, networkId, ready.info, reloadKey = ready.fromCopy, modifier = Modifier.weight(1f), record = record,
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
    }
    return
  }
  Column(modifier.fillMaxSize().padding(Spacing.gutter), verticalArrangement = Arrangement.spacedBy(Spacing.s12)) {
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

@Composable
private fun Loading(modifier: Modifier) {
  Row(modifier.padding(Spacing.gutter), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s12)) {
    CircularProgressIndicator(Modifier.padding(0.dp))
    Text(stringResource(R.string.network_loading), style = MaterialTheme.typography.bodyLarge)
  }
}
