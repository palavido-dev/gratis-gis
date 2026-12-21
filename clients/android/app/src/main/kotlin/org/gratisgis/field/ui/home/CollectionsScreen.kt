// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import androidx.compose.foundation.background
import androidx.compose.foundation.Image
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.produceState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.clickable
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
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
import androidx.compose.ui.unit.sp
import androidx.compose.ui.graphics.Color
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Banner
import org.gratisgis.field.core.design.FieldIcon
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.FieldTone
import org.gratisgis.field.core.design.ListRow
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.R as Design
import org.gratisgis.field.core.design.RowChevron
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.design.StatusChip
import org.gratisgis.field.core.network.ItemSummary
import org.gratisgis.field.feature.outbox.CollectionOutbox
import org.gratisgis.field.feature.outbox.observeBadge
import org.gratisgis.field.feature.outbox.observeByCollection
import org.gratisgis.field.feature.sync.CollectionEntry
import org.gratisgis.field.feature.sync.CollectionEntryRules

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
  onOpenDrafts: (ItemSummary) -> Unit,
  /** A form-only collection lists what this phone submitted. */
  onOpenSubmissions: (ItemSummary) -> Unit = {},
  onOpenAccount: () -> Unit,
  onOpenOutbox: () -> Unit,
  /** A utility network no collection is linked to opens on its own trace screen. */
  onOpenNetwork: (id: String, title: String) -> Unit = { _, _ -> },
  modifier: Modifier = Modifier,
) {
  val state by viewModel.state.collectAsStateWithLifecycle()
  val app = LocalContext.current.applicationContext as FieldApplication
  val unsent by remember(app) { app.outboxEnvironment.observeBadge() }.collectAsStateWithLifecycle(initialValue = 0)
  val unsentByCollection by remember(app) { app.outboxEnvironment.observeByCollection() }
    .collectAsStateWithLifecycle(initialValue = emptyMap())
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
    // Utility networks no collection is linked to, listed under the collections. A linked one is traced from its collection's map.
    var networkPulls by rememberSaveable { mutableStateOf(0) }
    val networks by produceState<List<org.gratisgis.field.ui.network.NetworkHost.Entry>?>(null, networkPulls) {
      value = app.networks.list(fresh = networkPulls > 0).entries
    }
    if (state.offlineCatalogue) {
      Banner(
        stringResource(if (state.keptLastList) R.string.collections_offline_last_list else R.string.collections_offline_catalogue),
        FieldTone.Warn,
        FieldIcons.cloudOff,
        Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
      )
    }
    if (state.signInAgain) {
      Banner(stringResource(R.string.collections_sign_in_again), FieldTone.Danger, FieldIcons.alertTriangle, Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8))
    }
    state.error?.let {
      Banner(it, FieldTone.Danger, FieldIcons.alertTriangle, Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8))
    }
    // Search by name, tag or description. It works on the list as it stands, so it works offline too.
    var query by rememberSaveable { mutableStateOf("") }
    if (state.collections.isNotEmpty()) {
      OutlinedTextField(
        value = query,
        onValueChange = { query = it },
        singleLine = true,
        placeholder = { Text(stringResource(R.string.collections_search)) },
        leadingIcon = { FieldIcon(FieldIcons.search, null) },
        trailingIcon = {
          if (query.isNotEmpty()) {
            IconButton(onClick = { query = "" }, modifier = Modifier.testTag("collections.search.clear")) {
              FieldIcon(FieldIcons.close, stringResource(R.string.collections_search_clear))
            }
          }
        },
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.gutter, vertical = Spacing.s8).testTag("collections.search"),
      )
    }
    // Group chips: only the sharing groups the person is in that hold collections. A collection can be in
    // several, so this is a filter and not a grouping of the list (rows would repeat). All is the default.
    var groupId by rememberSaveable { mutableStateOf<String?>(null) }
    val group = state.groups.firstOrNull { it.id == groupId }
    if (state.groups.isNotEmpty() && state.collections.isNotEmpty()) {
      Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = Spacing.gutter, vertical = Spacing.s4),
        horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
      ) {
        GroupChip(stringResource(R.string.collections_group_all), group == null, "collections.group.all") { groupId = null }
        for (g in state.groups) {
          GroupChip(g.title, group?.id == g.id, "collections.group.${g.id}") { groupId = g.id }
        }
      }
    }
    val shown = remember(state.collections, query, group) {
      val inGroup = group?.itemIds?.toSet()
      CollectionSearch.filter(CollectionSearch.inGroup(state.collections, inGroup), query)
    }
    // Networks no collection is linked to; a search keeps the ones whose name matches, as it does the collections.
    val found = run {
      val linked = linkedNetworkIds(state.collections)
      val words = query.lowercase().split(' ').filter { it.isNotEmpty() }
      networks.orEmpty().filter { n -> n.id !in linked && words.all { it in n.title.lowercase() } }
    }
    val online by app.connectivity.online.collectAsStateWithLifecycle()
    PullToRefreshBox(
      isRefreshing = state.busy,
      onRefresh = { viewModel.loadCollections(); networkPulls += 1 },
      modifier = Modifier.weight(1f).fillMaxWidth(),
    ) {
      LazyColumn(Modifier.fillMaxSize().testTag("collections.list")) {
        // The messages are rows of the list, so networks listed below them are never covered.
        if (state.collections.isEmpty() && !state.busy) {
          item(key = "collections-empty") {
            Text(
              stringResource(R.string.collections_empty),
              style = MaterialTheme.typography.bodyLarge,
              color = MaterialTheme.colorScheme.onSurfaceVariant,
              modifier = Modifier.padding(Spacing.gutter),
            )
          }
        }
        if (state.collections.isNotEmpty() && shown.isEmpty() && found.isEmpty()) {
          item(key = "collections-none") {
            Text(
              stringResource(R.string.collections_search_none),
              style = MaterialTheme.typography.bodyLarge,
              color = MaterialTheme.colorScheme.onSurfaceVariant,
              modifier = Modifier.padding(Spacing.gutter).testTag("collections.search.none"),
            )
          }
        }
        items(shown, key = { it.id }) { item ->
          // The map picture: what is on the phone at once, then a fresh one when there is a connection.
          val thumb by produceState<CollectionPicture?>(null, item.id, item.updatedAt, online) {
            value = viewModel.previews.cached(item.id)
            value = viewModel.previews.load(item, if (online) app.portal else null)
          }
          val downloaded = item.id in state.downloadedIds
          val drafts = state.draftCounts[item.id] ?: 0
          CollectionCard(
            title = item.title,
            thumb = thumb,
            downloaded = downloaded,
            drafts = drafts,
            unsent = unsentByCollection[item.id],
            onOpenOutbox = onOpenOutbox,
            onOpen = { onOpen(item) },
            onManage = { onManage(item) },
            onOpenDrafts = { onOpenDrafts(item) },
            onOpenSubmissions = if (CollectionEntryRules.resolve(item.data, emptyList()) == CollectionEntry.Form) ({ onOpenSubmissions(item) }) else null,
          )
          HorizontalDivider(color = MaterialTheme.colorScheme.outline)
        }
        if (found.isNotEmpty()) {
          item(key = "networks-header") {
            Text(
              stringResource(R.string.networks_title),
              style = MaterialTheme.typography.titleMedium,
              color = MaterialTheme.colorScheme.onSurfaceVariant,
              modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s12).testTag("collections.networks"),
            )
          }
          items(found, key = { "network-" + it.id }) { entry ->
            ListRow(
              title = entry.title,
              onClick = { onOpenNetwork(entry.id, entry.title) },
              leading = { FieldIcon(FieldIcons.layers, null, tint = MaterialTheme.colorScheme.primary) },
              trailing = { RowChevron() },
              modifier = Modifier.testTag("collections.network.${entry.id}"),
            )
            HorizontalDivider(color = MaterialTheme.colorScheme.outline)
          }
        }
      }
    }
  }
}

/** The ids of the utility networks some collection in the list is linked to (`networkId` in its data). */
internal fun linkedNetworkIds(collections: List<ItemSummary>): Set<String> =
  collections.mapNotNull { c -> (c.data?.get("networkId") as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotEmpty() } }.toSet()

/** A group filter chip: a 36 dp capsule, filled with the accent colour when it is the one chosen. */
@Composable
private fun GroupChip(label: String, selected: Boolean, tag: String, onClick: () -> Unit) {
  val shape = RoundedCornerShape(18.dp)
  Box(
    Modifier
      .height(36.dp)
      .clip(shape)
      .background(if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.background)
      .border(1.dp, if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outline, shape)
      .clickable(role = Role.Tab, onClick = onClick)
      .semantics { this.selected = selected }
      .padding(horizontal = Spacing.s16)
      .testTag(tag),
    contentAlignment = Alignment.Center,
  ) {
    Text(
      label,
      style = MaterialTheme.typography.labelLarge,
      color = if (selected) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurface,
      maxLines = 1,
    )
  }
}

/**
 * One collection as a card, like the PWA's catalog: a thumbnail tile on the left with a status dot
 * (green when it is on this device, grey when it is not), the title large, a clear action chip
 * under it and a chevron. The whole card opens the collection; the chip opens its page (updates,
 * offline areas, drafts), which the old kebab button did without saying so.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CollectionCard(
  title: String,
  thumb: CollectionPicture?,
  downloaded: Boolean,
  drafts: Int,
  unsent: CollectionOutbox?,
  onOpenOutbox: () -> Unit,
  onOpen: () -> Unit,
  onManage: () -> Unit,
  onOpenDrafts: () -> Unit,
  onOpenSubmissions: (() -> Unit)? = null,
) {
  Row(
    Modifier
      .fillMaxWidth()
      .clickable(role = Role.Button, onClick = onOpen)
      .padding(horizontal = Spacing.gutter, vertical = Spacing.s12)
      .testTag("collections.item"),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(Spacing.s16),
  ) {
    // The thumbnail tile. The portal's own thumbnail is an SVG with the title across it, which the app
    // cannot draw; the portal draws a small picture of the collection's map instead (collection-preview.ts).
    Box(Modifier.size(width = 96.dp, height = 64.dp).testTag("collections.thumb")) {
      Box(
        Modifier
          .fillMaxSize()
          .clip(RoundedCornerShape(8.dp))
          .background(MaterialTheme.colorScheme.surfaceVariant)
          .border(1.dp, MaterialTheme.colorScheme.outline, RoundedCornerShape(8.dp)),
        contentAlignment = Alignment.Center,
      ) {
        // The collection's map when the portal could draw one; the icon tile when not (form-only, no basemap, older portal).
        if (thumb != null) {
          Image(thumb.bitmap.asImageBitmap(), null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize().testTag("collections.thumb.image"))
          // The basemap's credit line (the OpenStreetMap tile policy asks for it on the picture), small in the corner.
          if (thumb.attribution.isNotEmpty()) {
            Text(
              thumb.attribution,
              style = MaterialTheme.typography.labelSmall.copy(fontSize = 9.sp),
              color = Color.Black.copy(alpha = 0.75f),
              maxLines = 1,
              overflow = TextOverflow.Ellipsis,
              modifier = Modifier
                .align(Alignment.BottomStart)
                .background(Color.White.copy(alpha = 0.7f), RoundedCornerShape(topEnd = 4.dp))
                .padding(horizontal = 3.dp)
                .widthIn(max = 80.dp)
                .testTag("collections.thumb.attribution"),
            )
          }
        } else {
          FieldIcon(FieldIcons.clipboardList, null, tint = MaterialTheme.colorScheme.primary, size = 28.dp)
        }
      }
      Box(
        Modifier
          .align(Alignment.BottomEnd)
          .offset(x = 4.dp, y = 4.dp)
          .size(16.dp)
          .background(MaterialTheme.colorScheme.background, CircleShape)
          .padding(2.dp)
          .background(if (downloaded) Contour.colors.success else Contour.colors.muted.copy(alpha = 0.5f), CircleShape)
          .testTag(if (downloaded) "collections.dot.on" else "collections.dot.off"),
      )
    }
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Text(title, style = MaterialTheme.typography.titleLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
      // Chips wrap to a second line on a narrow screen instead of pushing Manage out of reach.
      FlowRow(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        // The state in words and a glyph, not only the dot's colour: it must read in sunlight. The title
        // comes first in reading order, so TalkBack says the name, then where the collection is.
        StatusChip(
          stringResource(if (downloaded) R.string.collections_state_on else R.string.collections_state_off),
          if (downloaded) FieldTone.Success else FieldTone.Neutral,
          if (downloaded) FieldIcons.check else FieldIcons.cloudOff,
          modifier = Modifier.testTag(if (downloaded) "collections.state.on" else "collections.state.off"),
          evenHeight = true,
        )
        StatusChip(
          stringResource(R.string.collections_manage_chip),
          FieldTone.Neutral,
          FieldIcons.layers,
          modifier = Modifier.testTag("collections.manage"),
          onClick = onManage,
          description = stringResource(R.string.collections_manage),
          evenHeight = true,
        )
        if (onOpenSubmissions != null) {
          StatusChip(
            stringResource(R.string.submissions_chip),
            FieldTone.Neutral,
            FieldIcons.clipboardList,
            modifier = Modifier.testTag("collections.submissions"),
            onClick = onOpenSubmissions,
            description = stringResource(R.string.submissions_title),
            evenHeight = true,
          )
        }
        if (unsent != null && unsent.total > 0) {
          // Unsent edits, as the web card's "Sync N" chip: amber when something needs the person.
          val count = pluralStringResource(R.plurals.collections_unsent, unsent.total, unsent.total)
          StatusChip(
            count,
            if (unsent.needsYou > 0) FieldTone.Warn else FieldTone.Info,
            FieldIcons.cloudUpload,
            modifier = Modifier.testTag("collections.unsent"),
            evenHeight = true,
            onClick = onOpenOutbox,
            // The description replaces the chip's text for TalkBack, so it carries the count and the amber state too.
            description = if (unsent.needsYou > 0) {
              stringResource(R.string.collections_unsent_open_needs_you, count, unsent.needsYou)
            } else {
              stringResource(R.string.collections_unsent_open, count)
            },
          )
        }
        if (drafts > 0) {
          val label = pluralStringResource(R.plurals.collections_drafts, drafts, drafts)
          StatusChip(
            label,
            FieldTone.Neutral,
            FieldIcons.pencil,
            modifier = Modifier.testTag("collections.drafts"),
            onClick = onOpenDrafts,
            description = stringResource(R.string.collections_drafts_open, label),
            evenHeight = true,
          )
        }
      }
    }
    FieldIcon(FieldIcons.chevronRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
  }
}
