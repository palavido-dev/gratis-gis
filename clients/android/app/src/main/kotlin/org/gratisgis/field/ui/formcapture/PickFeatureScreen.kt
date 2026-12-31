// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay
import org.gratisgis.field.R
import org.gratisgis.field.feature.capture.Navigation
import org.gratisgis.field.feature.capture.PickAnswer
import org.gratisgis.field.feature.capture.PickSource
import org.gratisgis.field.feature.capture.formatMetres
import org.gratisgis.field.feature.map.LatLon

/**
 * Choose a feature of another layer for a form: a search box and a list, nearest first when the phone knows where it is,
 * each row with how far away it is so two with the same name can be told apart. The layer is the phone's own copy for the
 * collection, else the portal (with a signal), else the screen says it is not here. Only a reference is saved. Same
 * layout on iOS.
 */
@Composable
fun PickFeatureScreen(
  viewModel: ShapeHost,
  questionKey: String,
  onDone: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val q = remember(questionKey) { viewModel.question(questionKey) }
  val itemId = q?.sourceItemId
  var query by rememberSaveable(questionKey) { mutableStateOf("") }
  var result by remember { mutableStateOf<PickSource.Search?>(null) }
  var loading by remember { mutableStateOf(true) }
  val online by viewModel.online.collectAsStateWithLifecycle()
  val near = remember(questionKey) { viewModel.currentLocation()?.let { LatLon(it.first, it.second) } }

  LaunchedEffect(query, online, itemId) {
    if (itemId == null) return@LaunchedEffect
    // A typed search waits for a pause in the typing; the first list does not.
    if (query.isNotBlank()) delay(300)
    loading = true
    result = viewModel.pickSearch(itemId, q?.sourceLayerKey, query, near)
    loading = false
  }

  Surface(modifier.fillMaxSize().testTag("form.pick.screen"), color = MaterialTheme.colorScheme.background) {
    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Text(q?.label?.ifBlank { null } ?: stringResource(R.string.pick_title), style = MaterialTheme.typography.titleMedium)
      if (itemId == null) {
        Text(stringResource(R.string.pick_no_source), modifier = Modifier.testTag("form.pick.nosource"))
      } else {
        OutlinedTextField(
          value = query,
          onValueChange = { query = it },
          label = { Text(stringResource(R.string.pick_search)) },
          singleLine = true,
          modifier = Modifier.fillMaxWidth().testTag("form.pick.search"),
        )
        when (val r = result) {
          null -> Text(stringResource(R.string.pick_loading))
          PickSource.Search.NotAvailable ->
            Text(stringResource(R.string.pick_not_here), modifier = Modifier.testTag("form.pick.nothere"))
          is PickSource.Search.Found -> {
            if (!r.kept) Text(stringResource(R.string.pick_from_portal), style = MaterialTheme.typography.bodySmall)
            if (r.items.isEmpty() && !loading) {
              Text(stringResource(R.string.pick_none_found), modifier = Modifier.testTag("form.pick.empty"))
            }
            LazyColumn(Modifier.weight(1f).fillMaxWidth().testTag("form.pick.list")) {
              items(r.items, key = { it.id }) { c ->
                Column(
                  Modifier.fillMaxWidth().heightIn(min = 56.dp)
                    .clickable {
                      viewModel.rememberPick(itemId, r.layerKey, c.id, c.name)
                      viewModel.shapeDrawn(questionKey, PickAnswer.toAnswer(itemId, r.layerKey, c.id))
                      onDone()
                    }
                    .padding(vertical = 8.dp)
                    .testTag("form.pick.row.${c.id}"),
                ) {
                  Text(c.name.ifBlank { stringResource(R.string.pick_unnamed) }, style = MaterialTheme.typography.bodyLarge)
                  val away = if (near != null && c.at != null) formatMetres(Navigation.distanceMetres(near, c.at!!)) else null
                  if (away != null) Text(away, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("form.pick.away.${c.id}"))
                }
                HorizontalDivider()
              }
            }
          }
        }
      }
      OutlinedButton(onClick = onDone, modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("form.pick.back")) {
        Text(stringResource(android.R.string.cancel))
      }
    }
  }
}
