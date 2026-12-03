// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Banner
import org.gratisgis.field.core.design.FieldIcon
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.FieldTone
import org.gratisgis.field.core.design.ListRow
import org.gratisgis.field.core.design.R as Design
import org.gratisgis.field.core.design.RowChevron
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.design.StatusChip
import org.gratisgis.field.core.network.ItemSummary
import org.gratisgis.field.feature.outbox.observeBadge

/**
 * The home screen (the PWA's catalog): a large title, the account button at
 * the top left and the Outbox at the top right with a count while anything
 * waits, then one row per collection. A collection on the device opens on
 * its map; the overflow button opens its page (updates, offline areas,
 * drafts). Pull down to refresh the list. Signing out lives in Account.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CollectionsScreen(
  viewModel: HomeViewModel,
  onOpen: (ItemSummary) -> Unit,
  onManage: (ItemSummary) -> Unit,
  onOpenAccount: () -> Unit,
  onOpenOutbox: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val state by viewModel.state.collectAsStateWithLifecycle()
  val app = LocalContext.current.applicationContext as FieldApplication
  val unsent by remember(app) { app.outboxEnvironment.observeBadge() }.collectAsStateWithLifecycle(initialValue = 0)
  // Drafts and downloads change while other screens are open.
  LaunchedEffect(Unit) { viewModel.refreshLocal() }

  Column(modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
    Row(
      Modifier.fillMaxWidth().padding(horizontal = Spacing.s4),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      IconButton(onClick = onOpenAccount, modifier = Modifier.size(Spacing.touchTarget).testTag("collections.account")) {
        FieldIcon(FieldIcons.account, stringResource(R.string.collections_account), tint = MaterialTheme.colorScheme.primary, size = 28.dp)
      }
      Spacer(Modifier.weight(1f))
      IconButton(onClick = onOpenOutbox, modifier = Modifier.size(Spacing.touchTarget).testTag("collections.outbox")) {
        BadgedBox(
          badge = {
            if (unsent > 0) Badge(Modifier.testTag("badge.outbox")) { Text(unsent.toString()) }
          },
        ) {
          FieldIcon(FieldIcons.cloudUpload, stringResource(Design.string.screen_outbox), tint = MaterialTheme.colorScheme.primary, size = 28.dp)
        }
      }
    }
    Text(
      stringResource(Design.string.screen_collections),
      style = MaterialTheme.typography.headlineLarge,
      modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s4),
    )
    if (state.offlineCatalogue) {
      Banner(
        stringResource(R.string.collections_offline_catalogue),
        FieldTone.Warn,
        FieldIcons.cloudOff,
        Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
      )
    }
    state.error?.let {
      Banner(it, FieldTone.Danger, FieldIcons.alertTriangle, Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8))
    }
    PullToRefreshBox(
      isRefreshing = state.busy,
      onRefresh = viewModel::loadCollections,
      modifier = Modifier.weight(1f).fillMaxWidth(),
    ) {
      if (state.collections.isEmpty() && !state.busy) {
        Box(Modifier.fillMaxSize().padding(Spacing.gutter)) {
          Text(
            stringResource(R.string.collections_empty),
            style = MaterialTheme.typography.bodyLarge,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
        }
      }
      LazyColumn(Modifier.fillMaxSize().testTag("collections.list")) {
        items(state.collections, key = { it.id }) { item ->
          val downloaded = item.id in state.downloadedIds
          val drafts = state.draftCounts[item.id] ?: 0
          ListRow(
            title = item.title,
            meta = stringResource(if (downloaded) R.string.collections_downloaded else R.string.collections_not_downloaded),
            onClick = { onOpen(item) },
            modifier = Modifier.testTag("collections.item"),
            chips = if (drafts > 0) {
              {
                StatusChip(
                  pluralStringResource(R.plurals.collections_drafts, drafts, drafts),
                  FieldTone.Neutral,
                  FieldIcons.pencil,
                )
              }
            } else null,
            trailing = {
              IconButton(
                onClick = { onManage(item) },
                modifier = Modifier.size(Spacing.touchTarget).testTag("collections.manage"),
              ) {
                FieldIcon(FieldIcons.moreVertical, stringResource(R.string.collections_manage), tint = MaterialTheme.colorScheme.onSurfaceVariant)
              }
            },
          )
          HorizontalDivider(color = MaterialTheme.colorScheme.outline)
        }
      }
    }
  }
}
