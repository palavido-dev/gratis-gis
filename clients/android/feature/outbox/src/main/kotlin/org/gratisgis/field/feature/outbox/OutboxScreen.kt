// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.outbox

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.feature.sync.ConflictReapplyPlan
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.R as Design
import org.gratisgis.field.core.design.Spacing

/**
 * The Outbox tab (design 3a): what is queued on this device, refusals
 * and conflicts pinned above the rest, and one Sync now button. Rows
 * leave the list when they reach the portal.
 */
@Composable
fun OutboxScreen(environment: OutboxEnvironment, modifier: Modifier = Modifier, focusCollectionId: String? = null) {
  val controller = remember(environment) { OutboxController(environment) }
  val rows by remember(environment) { environment.observeRows() }.collectAsState(initial = emptyList())
  val ui by controller.state.collectAsState()
  val scope = rememberCoroutineScope()
  val summary = OutboxModel.summary(rows)
  val photos by remember(environment) { environment.observePhotos() }.collectAsState(initial = 0)
  val refused by remember(environment) { environment.observeRefusedPhotos() }.collectAsState(initial = emptyList())
  val online by remember(environment) { environment.observeOnline() }.collectAsState(initial = true)
  val sendMinutes by remember(environment) { environment.observeSendMinutes() }.collectAsState(initial = 0)
  val signedIn = remember(environment, rows) { environment.accountScope() != null }
  val photoTimes by remember(environment) { environment.observePhotoTimes() }.collectAsState(initial = emptyList())
  // Only when something has been waiting a good while: a clean Outbox shows no extra button.
  val offerRescue = RescueFile.offer(rows, photoTimes, java.time.Instant.now())

  var askRescue by remember { mutableStateOf(false) }

  Column(modifier.fillMaxSize().testTag("screen.outbox")) {
    // The way out sits on the title line, where it takes no row space: the rows below must keep their room.
    Row(
      Modifier.fillMaxWidth().padding(horizontal = Spacing.s16, vertical = Spacing.s12),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(Spacing.s12),
    ) {
      Text(
        stringResource(Design.string.screen_outbox),
        style = MaterialTheme.typography.headlineMedium,
        color = MaterialTheme.colorScheme.onBackground,
        modifier = Modifier.weight(1f),
      )
      if (offerRescue) {
        Text(
          stringResource(R.string.outbox_rescue_link),
          style = MaterialTheme.typography.labelLarge,
          color = MaterialTheme.colorScheme.primary,
          modifier = Modifier.clickable(enabled = !ui.busy, role = Role.Button) { askRescue = true }.testTag("outbox.rescue"),
        )
      }
    }
    Text(
      summarySentence(summary.total, photos),
      style = MaterialTheme.typography.bodyLarge,
      modifier = Modifier.padding(horizontal = Spacing.s16).testTag("outbox.summary"),
    )
    SummarySegments(summary, Modifier.padding(horizontal = Spacing.s16, vertical = Spacing.s8))
    // Work the person left under an earlier address stays where it is; this says so, quietly, with a way to send it here.
    val elsewhere by produceState<FiledUnderAnotherAddress?>(null, environment, rows) { value = environment.filedUnderAnotherAddress() }
    elsewhere?.let { note ->
      Row(
        Modifier.fillMaxWidth().padding(horizontal = Spacing.s16, vertical = Spacing.s4),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.s12),
      ) {
        Text(
          stringResource(R.string.outbox_filed_elsewhere, note.items, note.host),
          style = MaterialTheme.typography.bodyMedium,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.weight(1f).testTag("outbox.filed_elsewhere"),
        )
        Text(
          stringResource(R.string.outbox_filed_elsewhere_review),
          style = MaterialTheme.typography.labelLarge,
          color = MaterialTheme.colorScheme.primary,
          modifier = Modifier.clickable(role = Role.Button) { scope.launch { environment.reviewFiledUnderAnotherAddress() } }.testTag("outbox.filed_elsewhere_review"),
        )
      }
    }
    // A record edited at the earlier address and again at this one keeps both unfinished edits; the person decides which one to open.
    var versionTick by remember { mutableIntStateOf(0) }
    var versionOpen by remember { mutableIntStateOf(0) }
    val otherVersion by produceState<FiledUnderAnotherAddress?>(null, environment, rows, versionTick) { value = environment.otherVersionKept() }
    otherVersion?.let { note ->
      Row(
        Modifier.fillMaxWidth().padding(horizontal = Spacing.s16, vertical = Spacing.s4),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.s12),
      ) {
        Text(
          stringResource(R.string.outbox_other_version, note.items, note.host),
          style = MaterialTheme.typography.bodyMedium,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.weight(1f).testTag("outbox.other_version"),
        )
        Text(
          stringResource(R.string.outbox_other_version_switch),
          style = MaterialTheme.typography.labelLarge,
          color = MaterialTheme.colorScheme.primary,
          modifier = Modifier.clickable(role = Role.Button) {
            scope.launch { versionOpen = environment.switchToOtherVersion(); versionTick++ }
          }.testTag("outbox.other_version_switch"),
        )
      }
      if (versionOpen > 0) {
        Text(
          stringResource(R.string.outbox_other_version_open),
          style = MaterialTheme.typography.bodyMedium,
          color = MaterialTheme.colorScheme.error,
          modifier = Modifier.padding(horizontal = Spacing.s16).testTag("outbox.other_version_open"),
        )
      }
    }
    ui.notice?.let { Notice(it, Modifier.padding(horizontal = Spacing.s16, vertical = Spacing.s8)) }
    // Opened from a collection's page: its records and photos come first, and the page says so.
    if (focusCollectionId != null && (rows.any { it.collectionId != focusCollectionId } || refused.any { it.collectionId != focusCollectionId })) {
      Text(
        stringResource(R.string.outbox_focus_note),
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = Spacing.s16, vertical = Spacing.s4).testTag("outbox.focus_note"),
      )
    }

    if (rows.isEmpty() && refused.isEmpty()) {
      Column(
        Modifier.weight(1f).padding(Spacing.s24).testTag("outbox.empty"),
        verticalArrangement = Arrangement.spacedBy(Spacing.s8, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        // Every record is sent but some photos are still on the way: say so instead of "Nothing waiting".
        Text(stringResource(if (photos > 0) R.string.outbox_photos_sent_title else R.string.outbox_empty_title), style = MaterialTheme.typography.titleMedium)
        Text(
          stringResource(if (photos > 0) R.string.outbox_photos_sent_body else R.string.outbox_empty_body),
          style = MaterialTheme.typography.bodyMedium,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
      }
    } else {
      LazyColumn(
        Modifier.weight(1f).testTag("outbox.list"),
        verticalArrangement = Arrangement.spacedBy(Spacing.s8),
        contentPadding = PaddingValues(Spacing.s16),
      ) {
        // Photos the portal refused: nothing else will ever send them, so a person has to decide.
        if (refused.isNotEmpty()) {
          item(key = "section.refusedPhotos") {
            Text(
              "${stringResource(R.string.outbox_photos_refused)} (${refused.size})",
              style = MaterialTheme.typography.titleMedium,
              color = Contour.colors.danger,
              modifier = Modifier.padding(top = Spacing.s8).testTag("outbox.section.RefusedPhotos"),
            )
          }
          items(refused.sortedBy { if (it.collectionId == focusCollectionId) 0 else 1 }, key = { "photo.${it.id}" }) { blob ->
            RefusedPhotoCard(
              blob = blob,
              armed = ui.armedDiscard == blob.id,
              busy = ui.busy,
              onRetry = { scope.launch { controller.retryPhoto(blob) } },
              onDiscard = { scope.launch { controller.discardPhotoTapped(blob) } },
              onKeep = { scope.launch { controller.keepCopy(blob) } },
            )
          }
        }
        // Group explicitly so a header can never be emitted twice, whatever order the rows arrive in.
        val bySection = rows.groupBy { OutboxSection.of(it.status) }
        OutboxSection.entries.forEach { section ->
          val group = bySection[section].orEmpty().sortedBy { if (it.collectionId == focusCollectionId) 0 else 1 }
          if (group.isEmpty()) return@forEach
          item(key = "section.${section.name}") { SectionHeader(section, group.size) }
          items(group, key = { it.id }) { row ->
            RowCard(
              row = row,
              armed = ui.armedDiscard == row.id,
              busy = ui.busy,
              onRetry = { scope.launch { controller.retry(row) } },
              onDiscard = { scope.launch { controller.discardTapped(row) } },
              onReapply = { scope.launch { controller.prepareReapply(row) } },
              onSendWithout = { scope.launch { controller.askSendWithoutMissing(row) } },
            )
          }
        }
      }
    }

    // Why Send all is off is said in words, never just grey.
    val whyNot = when {
      ui.busy -> null
      !signedIn -> stringResource(R.string.outbox_notice_signed_out)
      summary.sendable == 0 -> if (summary.needsYou > 0) stringResource(R.string.outbox_why_needs_you) else null
      !online -> stringResource(R.string.outbox_why_offline)
      else -> null
    }
    Column(Modifier.fillMaxWidth().padding(horizontal = Spacing.s16).padding(top = Spacing.s8, bottom = Spacing.s16)) {
      whyNot?.let {
        Text(
          it,
          style = MaterialTheme.typography.bodyMedium,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.padding(bottom = Spacing.s8).testTag("outbox.why_not"),
        )
      }
      if (sendMinutes != 0) {
        Text(
          if (sendMinutes < 0) stringResource(R.string.outbox_mode_manual) else stringResource(R.string.outbox_mode_every, sendMinutes),
          style = MaterialTheme.typography.bodyMedium,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.padding(bottom = Spacing.s8).testTag("outbox.send_mode"),
        )
      }
      Button(
        onClick = { scope.launch { controller.syncNow() } },
        enabled = !ui.busy && summary.sendable > 0 && online && signedIn,
        modifier = Modifier
          .fillMaxWidth()
          .heightIn(min = Spacing.commitButton)
          .testTag("outbox.syncNow"),
      ) {
        Text(
          when {
            ui.busy -> stringResource(R.string.outbox_syncing)
            summary.sendable > 0 -> stringResource(R.string.outbox_sync_now_count, summary.sendable)
            else -> stringResource(R.string.outbox_sync_now)
          },
        )
      }
    }
  }

  if (askRescue) {
    AlertDialog(
      onDismissRequest = { askRescue = false },
      title = { Text(stringResource(R.string.outbox_rescue)) },
      text = { Text(stringResource(R.string.outbox_rescue_note), modifier = Modifier.testTag("outbox.rescue_note")) },
      confirmButton = {
        TextButton(
          onClick = { askRescue = false; scope.launch { controller.saveRescue() } },
          modifier = Modifier.testTag("outbox.rescue_save"),
        ) { Text(stringResource(R.string.outbox_rescue_save)) }
      },
      dismissButton = { TextButton(onClick = { askRescue = false }) { Text(stringResource(R.string.outbox_rescue_cancel)) } },
    )
  }

  ui.askSendWithout?.let { ask ->
    AlertDialog(
      onDismissRequest = controller::dismissSendWithout,
      title = { Text(stringResource(R.string.outbox_send_without)) },
      text = { Text(stringResource(R.string.outbox_send_without_note, ask.questions.joinToString(", ")), modifier = Modifier.testTag("outbox.sendWithout.note")) },
      confirmButton = {
        TextButton(
          onClick = { scope.launch { controller.sendWithoutMissing(ask.row) } },
          modifier = Modifier.testTag("outbox.sendWithout.confirm"),
        ) { Text(stringResource(R.string.outbox_send_without_go)) }
      },
      dismissButton = { TextButton(onClick = controller::dismissSendWithout) { Text(stringResource(R.string.outbox_rescue_cancel)) } },
    )
  }

  ui.reapply?.let { prompt ->
    ReapplyDialog(prompt, onConfirm = { scope.launch { controller.confirmReapply() } }, onCancel = controller::dismissReapply)
  }
}

/** Which section of the list a row sits in: what needs a person comes first. */
internal enum class OutboxSection {
  NeedsYou, Sending, Waiting;

  companion object {
    fun of(status: OutboxStatus): OutboxSection = when (status) {
      OutboxStatus.Conflict, OutboxStatus.Failed -> NeedsYou
      OutboxStatus.Sending -> Sending
      OutboxStatus.Waiting -> Waiting
    }
  }
}

@Composable
private fun SectionHeader(section: OutboxSection, count: Int) {
  val title = when (section) {
    OutboxSection.NeedsYou -> stringResource(R.string.outbox_needs_you)
    OutboxSection.Sending -> stringResource(R.string.outbox_count_sending)
    OutboxSection.Waiting -> stringResource(R.string.outbox_count_waiting)
  }
  Text(
    "$title ($count)",
    style = MaterialTheme.typography.titleMedium,
    color = if (section == OutboxSection.NeedsYou) Contour.colors.danger else MaterialTheme.colorScheme.onSurface,
    modifier = Modifier.padding(top = Spacing.s8).testTag("outbox.section.${section.name}"),
  )
}

/** One sentence that answers "is it all sent?": records and photos still on this device. */
@Composable
private fun summarySentence(records: Int, photos: Int): String {
  if (records == 0 && photos == 0) return stringResource(R.string.outbox_summary_clear)
  val recordsText = if (records > 0) pluralStringResource(R.plurals.outbox_n_records, records, records) else null
  val photosText = if (photos > 0) pluralStringResource(R.plurals.outbox_n_photos, photos, photos) else null
  val list = if (recordsText != null && photosText != null) {
    stringResource(R.string.outbox_summary_and, recordsText, photosText)
  } else {
    recordsText ?: photosText.orEmpty()
  }
  return stringResource(R.string.outbox_summary, list)
}

/** Three segments that wrap instead of cutting off on a narrow phone. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SummarySegments(summary: OutboxSummary, modifier: Modifier = Modifier) {
  val c = Contour.colors
  FlowRow(modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(Spacing.s8), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
    Segment(summary.waiting, stringResource(R.string.outbox_count_waiting), c.warn, "outbox.count.waiting")
    Segment(summary.sending, stringResource(R.string.outbox_count_sending), c.info, "outbox.count.sending")
    Segment(summary.needsYou, stringResource(R.string.outbox_needs_you), c.danger, "outbox.count.needs_you")
  }
}

@Composable
private fun Segment(count: Int, label: String, tint: Color, tag: String) {
  Row(
    Modifier
      .background(tint.copy(alpha = 0.12f), MaterialTheme.shapes.medium)
      .padding(horizontal = Spacing.s12, vertical = Spacing.s8)
      .testTag(tag),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
  ) {
    Text(count.toString(), style = MaterialTheme.typography.titleLarge, color = tint)
    Text(label, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
  }
}

@Composable
private fun Notice(notice: OutboxNotice, modifier: Modifier = Modifier) {
  val text = when (notice) {
    OutboxNotice.SignedOut -> stringResource(R.string.outbox_notice_signed_out)
    is OutboxNotice.Synced -> stringResource(R.string.outbox_notice_synced, notice.sent, notice.waiting, notice.parked)
    OutboxNotice.Reapplied -> stringResource(R.string.outbox_notice_reapplied)
    OutboxNotice.StillInConflict -> stringResource(R.string.outbox_notice_still_conflict)
    OutboxNotice.LiveRecordUnreadable -> stringResource(R.string.outbox_reason_live_unreadable)
    OutboxNotice.StandInHeld -> stringResource(R.string.outbox_reason_sketch_too_large)
    is OutboxNotice.Problem -> stringResource(R.string.outbox_notice_problem, notice.text)
  }
  Text(text, style = MaterialTheme.typography.bodySmall, modifier = modifier.testTag("outbox.notice"))
}

@Composable
private fun RowCard(
  row: OutboxRow,
  armed: Boolean,
  busy: Boolean,
  onRetry: () -> Unit,
  onDiscard: () -> Unit,
  onReapply: () -> Unit,
  onSendWithout: () -> Unit,
) {
  val c = Contour.colors
  val tint = when (row.status) {
    OutboxStatus.Waiting -> c.warn
    OutboxStatus.Sending -> c.info
    OutboxStatus.Failed, OutboxStatus.Conflict -> c.danger
  }
  val statusLabel = when (row.status) {
    OutboxStatus.Waiting -> stringResource(R.string.outbox_status_waiting)
    OutboxStatus.Sending -> stringResource(R.string.outbox_status_sending)
    OutboxStatus.Failed -> stringResource(R.string.outbox_status_failed)
    OutboxStatus.Conflict -> stringResource(R.string.outbox_status_conflict)
  }
  val op = when (row.op) {
    "insert" -> stringResource(R.string.outbox_op_insert)
    "delete" -> stringResource(R.string.outbox_op_delete)
    else -> stringResource(R.string.outbox_op_update)
  }
  Card(Modifier.fillMaxWidth().testTag("outbox.row.${row.id}")) {
    Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        Box(Modifier.size(11.dp).background(tint, CircleShape))
        Column(Modifier.weight(1f)) {
          Text(
            row.title?.let { stringResource(R.string.outbox_row_named, op, it) } ?: stringResource(R.string.outbox_row_title, op, row.layerKey, row.shortId),
            style = MaterialTheme.typography.titleSmall,
          )
          Text(
            statusLabel,
            style = MaterialTheme.typography.labelMedium,
            color = tint,
            modifier = Modifier.testTag("outbox.status.${row.status.name}"),
          )
        }
      }
      if (row.waitsForParent && row.status != OutboxStatus.Sending) {
        Text(
          stringResource(R.string.outbox_waiting_for_parent),
          style = MaterialTheme.typography.bodyMedium,
          modifier = Modifier.testTag("outbox.waitsForParent.${row.id}"),
        )
      }
      row.reason?.let {
        Text(
          reasonText(it),
          style = MaterialTheme.typography.bodyMedium,
          modifier = Modifier.testTag("outbox.reason.${row.id}"),
        )
      }
      if (row.status == OutboxStatus.Conflict) ConflictVersions(row)
      Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        if (row.canReapply) {
          Button(onClick = onReapply, enabled = !busy, modifier = Modifier.testTag("outbox.reapply.${row.id}")) {
            Text(stringResource(R.string.outbox_reapply))
          }
        }
        if (row.canRetry) {
          OutlinedButton(onClick = onRetry, enabled = !busy, modifier = Modifier.testTag("outbox.retry.${row.id}")) {
            Text(stringResource(R.string.outbox_retry))
          }
        }
        if (org.gratisgis.field.feature.sync.MissingFile.isMissing(row.entity.failureJson)) {
          OutlinedButton(onClick = onSendWithout, enabled = !busy, modifier = Modifier.testTag("outbox.sendWithout.${row.id}")) {
            Text(stringResource(R.string.outbox_send_without))
          }
        }
        if (row.canDiscard) {
          TextButton(onClick = onDiscard, modifier = Modifier.testTag("outbox.discard.${row.id}")) {
            Text(
              stringResource(if (armed) R.string.outbox_discard_confirm else R.string.outbox_discard),
              color = c.danger,
            )
          }
        }
      }
    }
  }
}

@Composable
private fun RefusedPhotoCard(blob: BlobEntity, armed: Boolean, busy: Boolean, onRetry: () -> Unit, onDiscard: () -> Unit, onKeep: () -> Unit) {
  val reason = OutboxModel.parseReason(blob.failureJson)
  val stranded = isStrandedEntryFile(blob)
  Card(Modifier.fillMaxWidth().testTag("outbox.photo.${blob.id}")) {
    Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Text(blob.fileName, style = MaterialTheme.typography.titleSmall)
      if (stranded) {
        // Which question and record it was taken for, in the person's words as far as the phone knows them.
        val question = blob.fieldKey.orEmpty().substringAfterLast('.')
        Text(
          stringResource(R.string.outbox_photo_unplaced, question, blob.layerKey, blob.globalId.take(8)),
          style = MaterialTheme.typography.bodyMedium,
          modifier = Modifier.testTag("outbox.photo.reason.${blob.id}"),
        )
      } else {
        Text(
          reason?.let { reasonText(it) } ?: stringResource(R.string.outbox_reason_refused),
          style = MaterialTheme.typography.bodyMedium,
          modifier = Modifier.testTag("outbox.photo.reason.${blob.id}"),
        )
      }
      Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        // A stranded file cannot be sent again: it has no place left to go.
        if (stranded) {
          OutlinedButton(onClick = onKeep, enabled = !busy, modifier = Modifier.testTag("outbox.photo.keep.${blob.id}")) {
            Text(stringResource(R.string.outbox_keep_copy))
          }
        } else {
          OutlinedButton(onClick = onRetry, enabled = !busy, modifier = Modifier.testTag("outbox.photo.retry.${blob.id}")) {
            Text(stringResource(R.string.outbox_retry))
          }
        }
        TextButton(onClick = onDiscard, enabled = !busy, modifier = Modifier.testTag("outbox.photo.discard.${blob.id}")) {
          Text(
            stringResource(if (armed) R.string.outbox_discard_confirm else R.string.outbox_discard),
            color = Contour.colors.danger,
          )
        }
      }
    }
  }
}

/** Both sides of a conflict: what this device queued, and what the server holds now. */
@Composable
private fun ConflictVersions(row: OutboxRow) {
  Column(Modifier.testTag("outbox.versions.${row.id}"), verticalArrangement = Arrangement.spacedBy(Spacing.s4)) {
    VersionBlock(stringResource(R.string.outbox_your_edit), row.queued)
    when (val server = row.server) {
      ServerVersion.Deleted -> VersionBlock(stringResource(R.string.outbox_on_server), emptyList(), stringResource(R.string.outbox_deleted_on_server))
      is ServerVersion.Values -> VersionBlock(stringResource(R.string.outbox_on_server), server.values)
      null -> Unit
    }
  }
}

@Composable
private fun VersionBlock(title: String, values: List<Pair<String, String>>, note: String? = null) {
  Column {
    Text(title, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    note?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
    values.forEach { (k, v) ->
      Text(stringResource(R.string.outbox_value_line, k, v), style = MaterialTheme.typography.bodySmall)
    }
  }
}

@Composable
private fun ReapplyDialog(prompt: ReapplyPrompt, onConfirm: () -> Unit, onCancel: () -> Unit) {
  val message = when (prompt.plan) {
    is ConflictReapplyPlan.Patch -> R.string.outbox_reapply_patch
    is ConflictReapplyPlan.Delete -> R.string.outbox_reapply_delete
    is ConflictReapplyPlan.Post -> R.string.outbox_reapply_post
    else -> R.string.outbox_reapply_noop
  }
  AlertDialog(
    onDismissRequest = onCancel,
    title = { Text(stringResource(R.string.outbox_reapply_title)) },
    text = {
      Column(Modifier.testTag("outbox.reapply.dialog"), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        Text(stringResource(message))
        ConflictVersions(prompt.row)
      }
    },
    confirmButton = {
      TextButton(onClick = onConfirm, modifier = Modifier.testTag("outbox.reapply.confirm")) {
        Text(stringResource(R.string.outbox_reapply_confirm))
      }
    },
    dismissButton = {
      TextButton(onClick = onCancel, modifier = Modifier.testTag("outbox.reapply.cancel")) {
        Text(stringResource(R.string.outbox_reapply_cancel))
      }
    },
  )
}

@Composable
private fun reasonText(reason: OutboxReason): String {
  val server = reason.serverMessage
  return when (reason.code) {
    "sync.conflict" -> server ?: stringResource(R.string.outbox_reason_conflict)
    "sync.serverRefused", "sync.requestFailed" -> server ?: stringResource(R.string.outbox_reason_refused)
    "sync.serverRefusedWithStatus" -> {
      val status = reason.params["status"]
      // When the portal gave no sentence of its own, the number is put in plain words.
      when (if (server == null) StatusKind.of(status) else StatusKind.Other) {
        StatusKind.SignIn -> stringResource(R.string.outbox_reason_sign_in)
        StatusKind.Forbidden -> stringResource(R.string.outbox_reason_forbidden)
        StatusKind.TooLarge -> stringResource(R.string.outbox_reason_too_large, status ?: "")
        StatusKind.Server -> stringResource(R.string.outbox_reason_server_down, status ?: "")
        StatusKind.Other -> stringResource(R.string.outbox_reason_refused_status, server ?: stringResource(R.string.outbox_reason_refused), status ?: "")
      }
    }
    "sync.networkUnavailable", "sync.networkUnavailableDetail" -> stringResource(R.string.outbox_reason_network)
    "sync.unknownOp" -> stringResource(R.string.outbox_reason_unknown_op, reason.params["op"] ?: "")
    "sync.sketchTooLarge" -> stringResource(R.string.outbox_reason_sketch_too_large)
    "sync.timedOut" -> stringResource(R.string.outbox_pass_timed_out)
    "sync.unexpected" -> stringResource(R.string.outbox_reason_unexpected, reason.params["error"] ?: "")
    "legacy.text" -> reason.params["text"] ?: stringResource(R.string.outbox_reason_other, reason.code)
    else -> stringResource(R.string.outbox_reason_other, reason.code)
  }
}
