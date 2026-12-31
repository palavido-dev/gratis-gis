// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.sp
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.launch
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.FieldIcon
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.FieldSheet
import org.gratisgis.field.core.design.SecondaryButton
import org.gratisgis.field.core.design.SheetSnap
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.feature.capture.Measure
import org.gratisgis.field.feature.capture.Navigation
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.sync.RelatedLink
import org.gratisgis.field.feature.sync.RelatedRow
import org.gratisgis.field.feature.sync.RelatedRows

/**
 * Design `1h`: the feature's details over the map, in the shared [FieldSheet] so it can be pulled up to
 * read. Pinned at the top: a back link to the parent when this is a related record, the big title (the
 * feature's own name) with its coordinates and distance under it, and the three big actions. The body
 * scrolls: each value under its label in large type, and one collapsible section per related table.
 * Delete is pinned apart at the bottom. All sizes are sp, so the phone's font scale applies.
 */
@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
fun FeatureDetailsSheet(
  viewModel: FeatureDetailsViewModel,
  swatch: String?,
  onEdit: () -> Unit,
  onMove: () -> Unit,
  onNavigate: () -> Unit,
  onClose: () -> Unit,
  onDeleted: () -> Unit,
  modifier: Modifier = Modifier,
  /** Frame the feature on the map, above the sheet. The sheet stays open. */
  onZoom: () -> Unit = {},
  onOpenRelated: (RelatedLink, RelatedRow) -> Unit = { _, _ -> },
  onAddRelated: (RelatedLink) -> Unit = {},
  /** Back to the parent record, for a related record; null for a feature. */
  onBackToParent: (() -> Unit)? = null,
  onCoveredHeightChange: (Dp) -> Unit = {},
) {
  val s by viewModel.state.collectAsStateWithLifecycle()
  // Back from a related record's form (a screen of its own): the record just added shows at once.
  LifecycleResumeEffect(viewModel) {
    viewModel.refreshRelated()
    onPauseOrDispose {}
  }
  var openPhoto by rememberSaveable { mutableStateOf<Int?>(null) }
  var snap by rememberSaveable { mutableStateOf(SheetSnap.Half) }
  val c = Contour.colors

  FieldSheet(
    snap = snap,
    onSnapChange = { snap = it },
    handleDescription = stringResource(R.string.details_sheet_handle),
    stateDescription = stringResource(if (snap == SheetSnap.Half) R.string.form_sheet_half else R.string.form_sheet_full),
    modifier = modifier.testTag("feature.details"),
    halfFraction = 0.55f,
    fullFraction = 0.95f,
    onCoveredHeightChange = onCoveredHeightChange,
    handleTag = "feature.details.handle",
  ) {
    val here = rememberHere()
    Column(Modifier.fillMaxWidth().padding(horizontal = Spacing.gutter)) {
      if (onBackToParent != null && s.parentTitle != null) {
        // The way back to the parent record, always in sight: "< SW-03 Outfall at Mill Creek".
        Row(
          Modifier
            .fillMaxWidth()
            .heightIn(min = Spacing.touchTarget)
            .clickable(role = Role.Button, onClick = onBackToParent)
            .testTag("feature.details.back"),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
        ) {
          FieldIcon(FieldIcons.arrowLeft, stringResource(R.string.details_back_to, s.parentTitle.orEmpty()), tint = MaterialTheme.colorScheme.primary)
          Text(
            s.parentTitle.orEmpty(),
            style = MaterialTheme.typography.labelLarge,
            color = MaterialTheme.colorScheme.primary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
      Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(Spacing.s12)) {
        Box(
          Modifier
            .padding(top = 6.dp)
            .size(28.dp)
            .background(swatch?.let { runCatching { Color(android.graphics.Color.parseColor(it)) }.getOrNull() } ?: MaterialTheme.colorScheme.primary, CircleShape),
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
          Text(
            if (s.loading) stringResource(R.string.details_loading) else s.title.ifBlank { s.layerLabel },
            style = MaterialTheme.typography.headlineSmall,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.testTag("feature.details.title"),
          )
          if (s.subtitle.isNotBlank()) {
            Text(s.subtitle, style = MaterialTheme.typography.bodyMedium, color = c.muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
          }
          s.place?.let {
            val away = here?.let { h -> Navigation.target(viewModel.geometry, h)?.let { t -> Measure.formatLength(Navigation.distanceMetres(h, t)) } }
            Text(
              if (away != null) "$it  ·  $away" else it,
              style = MaterialTheme.typography.bodyMedium,
              fontFamily = FontFamily.Monospace,
              color = c.muted,
              modifier = Modifier.testTag("feature.details.place"),
            )
          }
          if (s.queued || s.refused) {
            // A pill, not bare text: the state is the first thing a collector checks on a record.
            Surface(
              shape = CircleShape,
              color = c.warn.copy(alpha = 0.16f),
              modifier = Modifier.padding(top = Spacing.s4).testTag(if (s.refused) "feature.details.refused" else "feature.details.queued"),
            ) {
              Text(
                stringResource(if (s.refused) R.string.details_refused else R.string.details_queued),
                style = MaterialTheme.typography.labelLarge,
                color = c.warn,
                modifier = Modifier.padding(horizontal = Spacing.s12, vertical = 4.dp),
              )
            }
          }
        }
        IconButton(onClick = onClose, modifier = Modifier.size(Spacing.touchTarget).testTag("feature.details.close")) {
          FieldIcon(FieldIcons.close, stringResource(R.string.details_close))
        }
      }

      if (!s.loading && !s.missing && !s.unreachable) {
        Row(Modifier.fillMaxWidth().padding(top = Spacing.s12), horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
          if (s.canEdit) {
            ActionTile(FieldIcons.pencil, stringResource(R.string.details_edit), onEdit, !s.busy, primary = true, modifier = Modifier.weight(1f).testTag("feature.edit"))
            if (s.canMove) {
              ActionTile(FieldIcons.move, stringResource(R.string.details_move), onMove, !s.busy, modifier = Modifier.weight(1f).testTag("feature.move"))
            }
          }
          if (s.hasGeometry) {
            // Open to anyone who can see the feature, edit rights or not: walking to it needs neither.
            ActionTile(FieldIcons.navigation, stringResource(R.string.details_navigate), onNavigate, true, modifier = Modifier.weight(1f).testTag("feature.navigate"))
            ActionTile(FieldIcons.crosshair, stringResource(R.string.inview_zoom), onZoom, true, modifier = Modifier.weight(1f).testTag("feature.zoom"))
          }
        }
      }
      HorizontalDivider(Modifier.padding(top = Spacing.s12), color = c.border)
    }

    when {
      s.loading -> Unit
      s.unreachable -> Column(Modifier.padding(Spacing.gutter).testTag("feature.details.unreachable")) {
        Text(stringResource(R.string.details_unreachable_title), style = MaterialTheme.typography.titleMedium)
        Text(stringResource(R.string.details_unreachable_body), modifier = Modifier.padding(top = Spacing.s8))
        SecondaryButton(
          text = stringResource(R.string.details_try_again),
          onClick = viewModel::retry,
          modifier = Modifier.padding(top = Spacing.s12).testTag("feature.details.retry"),
        )
      }
      s.missing -> Text(
        stringResource(if (s.goneOnPortal) R.string.details_gone_on_portal else R.string.details_missing),
        modifier = Modifier.padding(Spacing.gutter).testTag("feature.details.missing"),
      )
      else -> {
        val scope = rememberCoroutineScope()
        val scroll = rememberScrollState()
        // Always open at the first field, never part way down.
        LaunchedEffect(s.loading) { scroll.scrollTo(0) }
        val requesters = remember { HashMap<String, BringIntoViewRequester>() }
        val cardRequesters = s.related.associate { it.link.childLayerKey to requesters.getOrPut(it.link.childLayerKey) { BringIntoViewRequester() } }
        val closedSections = remember { mutableStateOf(setOf<String>()) }
        Column(
          Modifier.weight(1f, fill = false).verticalScroll(scroll).padding(horizontal = Spacing.gutter),
        ) {
          if (s.related.isNotEmpty()) {
            // Chips at the top that jump to each related table's section, as the web field app has them.
            Row(
              Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = Spacing.s8).testTag("feature.related.chips"),
              horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
            ) {
              s.related.forEach { section ->
                androidx.compose.material3.AssistChip(
                  onClick = {
                    closedSections.value = closedSections.value - section.link.childLayerKey
                    scope.launch { cardRequesters[section.link.childLayerKey]?.bringIntoView() }
                  },
                  label = { Text(if (section.capped) "${section.link.label} ${section.count}+" else "${section.link.label} ${section.count}", style = MaterialTheme.typography.labelLarge) },
                  modifier = Modifier.heightIn(min = Spacing.touchTarget).testTag("feature.related.chip.${section.link.childLayerKey}"),
                )
              }
            }
          }
          if (s.photos.isNotEmpty()) {
            PhotoStrip(s.photos, onOpen = { openPhoto = it }, modifier = Modifier.padding(vertical = Spacing.s8))
          }
          if (s.rows.isNotEmpty()) {
            Section(
              title = stringResource(R.string.details_fields),
              count = null,
              open = "fields" !in closedSections.value,
              onToggle = { closedSections.value = closedSections.value.toggle("fields") },
              tag = "feature.section.fields",
            ) {
              s.rows.forEachIndexed { i, row ->
                if (i > 0) HorizontalDivider(color = c.border)
                // The label sits above a large value, so a long value gets the whole width and wraps cleanly.
                Column(
                  Modifier.fillMaxWidth().padding(vertical = Spacing.s12).testTag("feature.row.${row.id}"),
                  verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                  Text(row.label, style = MaterialTheme.typography.bodyMedium, color = c.muted)
                  Text(row.value, style = MaterialTheme.typography.bodyLarge)
                  val context = LocalContext.current
                  row.files.forEach { file ->
                    TextButton(
                      onClick = { viewModel.openFile(file, context) },
                      modifier = Modifier.testTag("feature.file.open"),
                    ) { Text(file.name, style = MaterialTheme.typography.bodyLarge) }
                  }
                }
              }
            }
          }
          s.related.forEach { section ->
            val key = section.link.childLayerKey
            RelatedCard(
              section = section,
              language = viewModel.language,
              formatDateTime = viewModel::formatDateTime,
              open = key !in closedSections.value,
              onToggle = { closedSections.value = closedSections.value.toggle(key) },
              onOpen = { row -> onOpenRelated(section.link, row) },
              onAdd = { onAddRelated(section.link) },
              modifier = Modifier.padding(top = Spacing.s8).let { m -> cardRequesters[key]?.let { m.bringIntoViewRequester(it) } ?: m },
            )
          }
          s.lastEdited?.let {
            Text(
              it,
              style = MaterialTheme.typography.bodyMedium,
              color = c.muted,
              modifier = Modifier.padding(vertical = Spacing.s16).testTag("feature.details.edited"),
            )
          }
        }
      }
    }

    Column(Modifier.fillMaxWidth().padding(horizontal = Spacing.gutter)) {
      if (!s.loading && !s.missing && !s.unreachable && (s.queued || s.refused)) {
        Text(
          stringResource(if (s.refused) R.string.details_refused_note else R.string.details_queued_note),
          style = MaterialTheme.typography.bodyMedium,
          color = c.muted,
          modifier = Modifier.padding(top = Spacing.s8),
        )
      }
      s.message?.let {
        Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(top = Spacing.s8).testTag("feature.details.message"))
      }
      if (!s.loading && !s.missing && !s.unreachable) {
        when (val w = s.window) {
          EditWindow.Closed -> Text(
            stringResource(R.string.details_window_closed),
            style = MaterialTheme.typography.bodyMedium,
            color = c.muted,
            modifier = Modifier.padding(top = Spacing.s8).testTag("feature.window.closed"),
          )
          is EditWindow.Open -> Text(
            windowLeftText(w.millis),
            style = MaterialTheme.typography.bodyMedium,
            color = c.muted,
            modifier = Modifier.padding(top = Spacing.s8).testTag("feature.window.left"),
          )
          EditWindow.Unlimited -> Unit
        }
      }
      if (s.canDelete && !s.loading && !s.missing && !s.unreachable) {
        // Delete is apart below the actions, quiet and in the error colour, so a phantom touch on a wet
        // screen cannot reach it from Edit (it still asks before anything is lost).
        TextButton(
          onClick = viewModel::askDelete,
          enabled = !s.busy,
          colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
          modifier = Modifier.fillMaxWidth().heightIn(min = Spacing.touchTarget).testTag("feature.delete"),
        ) { Text(stringResource(R.string.details_delete), style = MaterialTheme.typography.labelLarge) }
      }
    }
  }

  openPhoto?.let { index ->
    if (s.photos.isEmpty()) openPhoto = null else PhotoViewer(s.photos, index, onClose = { openPhoto = null }, canDelete = s.canEdit, onDelete = viewModel::deletePhoto)
  }

  if (s.confirmDelete) {
    val warning = s.deleteWarning
    AlertDialog(
      onDismissRequest = viewModel::cancelDelete,
      title = {
        Text(stringResource(if (warning is DeleteWarning.Blocked) R.string.details_delete_blocked_title else R.string.details_delete_title))
      },
      text = {
        when (warning) {
          DeleteWarning.Plain -> Text(stringResource(R.string.details_delete_body))
          is DeleteWarning.Blocked -> Text(
            stringResource(R.string.details_delete_blocked_body, warning.label, warning.count),
            modifier = Modifier.testTag("feature.delete.blocked"),
          )
          is DeleteWarning.Related -> Column(verticalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.testTag("feature.delete.related")) {
            Text(stringResource(R.string.details_delete_body))
            if (warning.tables.isNotEmpty()) {
              Text(stringResource(R.string.details_delete_related, warning.tables.joinToString(", ") { (label, n) -> "$label ($n)" }))
            }
            if (warning.unknown) Text(stringResource(R.string.details_delete_related_unknown))
          }
        }
      },
      confirmButton = {
        if (warning !is DeleteWarning.Blocked) {
          TextButton(
            onClick = { viewModel.delete(onDeleted) },
            colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
            modifier = Modifier.heightIn(min = 56.dp).testTag("feature.delete.confirm"),
          ) {
            Text(stringResource(if (warning is DeleteWarning.Related) R.string.details_delete_all else R.string.details_delete))
          }
        }
      },
      dismissButton = {
        TextButton(onClick = viewModel::cancelDelete, modifier = Modifier.heightIn(min = 56.dp).testTag("feature.delete.cancel")) {
          Text(stringResource(R.string.dialog_cancel))
        }
      },
      modifier = Modifier.testTag("feature.delete.dialog"),
    )
  }
}

/** "3 days left to edit", in the largest whole unit. */
@Composable
private fun windowLeftText(millis: Long): String {
  val days = millis / 86_400_000L
  val hours = millis / 3_600_000L
  val minutes = maxOf(1L, millis / 60_000L)
  return when {
    days >= 1 -> pluralStringResource(R.plurals.details_window_days, days.toInt(), days.toInt())
    hours >= 1 -> pluralStringResource(R.plurals.details_window_hours, hours.toInt(), hours.toInt())
    else -> pluralStringResource(R.plurals.details_window_minutes, minutes.toInt(), minutes.toInt())
  }
}


private fun Set<String>.toggle(k: String): Set<String> = if (k in this) this - k else this + k

/** The phone's last position, for "120 m" under the title; null without permission or a fix. Not asked for here: the map already runs it. */
@Composable
private fun rememberHere(): LatLon? {
  val app = LocalContext.current.applicationContext as FieldApplication
  val loc by app.locationSource.state.collectAsStateWithLifecycle()
  val fix = loc.fix?.takeIf { loc.permissionGranted }
  return remember(fix) {
    Navigation.liveFix(fix, app.locationSource.nowElapsedMs())?.let { LatLon(it.lat, it.lon) }
  }
}

/** A big action: icon over a label, at least 72dp tall. [primary] fills it. The label stays on one line and shrinks to fit. */
@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
private fun ActionTile(
  icon: Int,
  label: String,
  onClick: () -> Unit,
  enabled: Boolean,
  modifier: Modifier = Modifier,
  primary: Boolean = false,
) {
  val bg = if (primary) MaterialTheme.colorScheme.primary else Contour.colors.surface2
  val fg = if (primary) MaterialTheme.colorScheme.onPrimary else Contour.colors.ink
  Surface(
    onClick = onClick,
    enabled = enabled,
    modifier = modifier.heightIn(min = 72.dp),
    shape = MaterialTheme.shapes.small,
    color = bg,
    contentColor = fg,
  ) {
    Column(
      Modifier.padding(horizontal = Spacing.s8, vertical = Spacing.s12),
      horizontalAlignment = Alignment.CenterHorizontally,
      verticalArrangement = Arrangement.spacedBy(Spacing.s4, Alignment.CenterVertically),
    ) {
      FieldIcon(icon, null)
      // One line that shrinks, never two: a long word (Navigate, Aproximar, Verschieben) would break mid-word beside three others.
      androidx.compose.foundation.text.BasicText(
        text = label,
        style = MaterialTheme.typography.labelLarge.copy(color = fg),
        maxLines = 1,
        overflow = TextOverflow.Clip,
        autoSize = androidx.compose.foundation.text.TextAutoSize.StepBased(minFontSize = 12.sp, maxFontSize = 17.sp),
      )
    }
  }
}

/** A collapsible block: a heading row (48dp or more, with a chevron), then [content] when open. */
@Composable
private fun Section(
  title: String,
  count: String?,
  open: Boolean,
  onToggle: () -> Unit,
  tag: String,
  modifier: Modifier = Modifier,
  content: @Composable () -> Unit,
) {
  val c = Contour.colors
  Column(modifier.fillMaxWidth().testTag(tag)) {
    Row(
      Modifier
        .fillMaxWidth()
        .heightIn(min = 56.dp)
        .clickable(role = Role.Button, onClick = onToggle)
        .testTag("$tag.toggle"),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
    ) {
      Text(title, style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
      if (count != null) Text(count, style = MaterialTheme.typography.labelLarge, color = c.muted, modifier = Modifier.testTag("$tag.count"))
      FieldIcon(
        if (open) FieldIcons.chevronDown else FieldIcons.chevronRight,
        stringResource(if (open) R.string.details_collapse else R.string.details_expand),
        tint = MaterialTheme.colorScheme.primary,
      )
    }
    if (open) content()
  }
}

/**
 * One related table under the feature, as a collapsible section: its name and count, the newest few
 * records (this device's unsent ones first, marked) with a date for a title and the summary under it,
 * See all, and "Add {record name}" in the table's own words, never a fixed one.
 */
@Composable
private fun RelatedCard(
  section: RelatedSection,
  language: String,
  formatDateTime: (String) -> String?,
  open: Boolean,
  onToggle: () -> Unit,
  onOpen: (RelatedRow) -> Unit,
  onAdd: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val link = section.link
  val c = Contour.colors
  var expanded by rememberSaveable(link.dataLayerId, link.childLayerKey) { mutableStateOf(false) }
  Surface(
    modifier = modifier.fillMaxWidth().testTag("feature.related.${link.childLayerKey}"),
    shape = MaterialTheme.shapes.medium,
    color = c.surface2,
  ) {
    Section(
      title = link.label,
      count = if (section.capped) "${section.count}+" else section.count.toString(),
      open = open,
      onToggle = onToggle,
      tag = "feature.related.${link.childLayerKey}.section",
      modifier = Modifier.padding(horizontal = Spacing.s12),
    ) {
      Column(Modifier.padding(bottom = Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s4)) {
        if (section.rows.isEmpty()) {
          Text(
            stringResource(if (section.unavailable) R.string.related_unavailable else R.string.related_none),
            style = MaterialTheme.typography.bodyMedium,
            color = c.muted,
          )
        }
        val shown = if (expanded) section.rows else section.rows.take(RelatedRows.PREVIEW)
        shown.forEach { row ->
          // A plain clickable row, not a button: a button's zero padding clipped the first letter of the line under the title.
          Row(
            Modifier
              .fillMaxWidth()
              .heightIn(min = 56.dp)
              .clickable(role = Role.Button) { onOpen(row) }
              .padding(vertical = Spacing.s8)
              .testTag("feature.related.row.${row.globalId}"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
          ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
              Text(
                RelatedRows.rowTitle(row, link.sortField, link.recordName, formatDateTime),
                style = MaterialTheme.typography.titleMedium,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
              )
              RelatedRows.rowSubtitle(row, link.sortField, link.summaryField, formatDateTime)?.let {
                Text(it, style = MaterialTheme.typography.bodyMedium, color = c.muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
              }
            }
            if (row.pending) {
              Text(stringResource(R.string.related_unsent), style = MaterialTheme.typography.labelMedium, color = c.warn)
            }
            FieldIcon(FieldIcons.chevronRight, null, tint = c.muted)
          }
        }
        if (section.rows.size > RelatedRows.PREVIEW) {
          TextButton(
            onClick = { expanded = !expanded },
            modifier = Modifier.heightIn(min = Spacing.touchTarget).testTag("feature.related.${link.childLayerKey}.more"),
          ) {
            Text(
              if (expanded) stringResource(R.string.related_see_fewer) else stringResource(R.string.related_see_all, section.rows.size),
              style = MaterialTheme.typography.labelLarge,
            )
          }
        }
        if (section.canAdd) {
          SecondaryButton(
            text = stringResource(R.string.related_add, RelatedRows.addName(link.recordName, language)),
            onClick = onAdd,
            icon = FieldIcons.plus,
            modifier = Modifier.fillMaxWidth().testTag("feature.related.${link.childLayerKey}.add"),
          )
        }
      }
    }
  }
}
