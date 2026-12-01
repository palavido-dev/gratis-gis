// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.outbox

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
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
fun OutboxScreen(environment: OutboxEnvironment, modifier: Modifier = Modifier) {
  val controller = remember(environment) { OutboxController(environment) }
  val rows by remember(environment) { environment.observeRows() }.collectAsState(initial = emptyList())
  val ui by controller.state.collectAsState()
  val scope = rememberCoroutineScope()
  val summary = OutboxModel.summary(rows)

  Column(modifier.fillMaxSize().testTag("screen.outbox")) {
    Text(
      stringResource(Design.string.screen_outbox),
      style = MaterialTheme.typography.headlineMedium,
      color = MaterialTheme.colorScheme.onBackground,
      modifier = Modifier.padding(horizontal = Spacing.s16, vertical = Spacing.s12),
    )
    SummaryTiles(summary, Modifier.padding(horizontal = Spacing.s16))
    ui.notice?.let { Notice(it, Modifier.padding(horizontal = Spacing.s16, vertical = Spacing.s8)) }

    if (rows.isEmpty()) {
      Column(
        Modifier.weight(1f).padding(Spacing.s24).testTag("outbox.empty"),
        verticalArrangement = Arrangement.spacedBy(Spacing.s8, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        Text(stringResource(R.string.outbox_empty_title), style = MaterialTheme.typography.titleMedium)
        Text(
          stringResource(R.string.outbox_empty_body),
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
        items(rows, key = { it.id }) { row ->
          RowCard(
            row = row,
            armed = ui.armedDiscard == row.id,
            busy = ui.busy,
            onRetry = { scope.launch { controller.retry(row) } },
            onDiscard = { scope.launch { controller.discardTapped(row) } },
            onReapply = { scope.launch { controller.prepareReapply(row) } },
          )
        }
      }
    }

    Button(
      onClick = { scope.launch { controller.syncNow() } },
      enabled = !ui.busy && summary.sendable > 0,
      modifier = Modifier
        .fillMaxWidth()
        .padding(Spacing.s16)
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

  ui.reapply?.let { prompt ->
    ReapplyDialog(prompt, onConfirm = { scope.launch { controller.confirmReapply() } }, onCancel = controller::dismissReapply)
  }
}

@Composable
private fun SummaryTiles(summary: OutboxSummary, modifier: Modifier = Modifier) {
  val c = Contour.colors
  Row(modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
    Tile(summary.waiting, stringResource(R.string.outbox_count_waiting), c.warn, "outbox.count.waiting", Modifier.weight(1f))
    Tile(summary.sending, stringResource(R.string.outbox_count_sending), c.info, "outbox.count.sending", Modifier.weight(1f))
    Tile(summary.failed, stringResource(R.string.outbox_count_failed), c.danger, "outbox.count.failed", Modifier.weight(1f))
    Tile(summary.conflict, stringResource(R.string.outbox_count_conflict), c.danger, "outbox.count.conflict", Modifier.weight(1f))
  }
}

@Composable
private fun Tile(count: Int, label: String, tint: Color, tag: String, modifier: Modifier) {
  Column(
    modifier
      .background(tint.copy(alpha = 0.12f), MaterialTheme.shapes.medium)
      .padding(Spacing.s8)
      .testTag(tag),
  ) {
    Text(count.toString(), style = MaterialTheme.typography.titleLarge, color = tint)
    Text(label, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
  }
}

@Composable
private fun Notice(notice: OutboxNotice, modifier: Modifier = Modifier) {
  val text = when (notice) {
    OutboxNotice.SignedOut -> stringResource(R.string.outbox_notice_signed_out)
    is OutboxNotice.Synced -> stringResource(R.string.outbox_notice_synced, notice.sent, notice.waiting, notice.parked)
    OutboxNotice.Reapplied -> stringResource(R.string.outbox_notice_reapplied)
    OutboxNotice.StillInConflict -> stringResource(R.string.outbox_notice_still_conflict)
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
            stringResource(R.string.outbox_row_title, op, row.layerKey, row.shortId),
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
    "sync.serverRefusedWithStatus" ->
      stringResource(R.string.outbox_reason_refused_status, server ?: stringResource(R.string.outbox_reason_refused), reason.params["status"] ?: "")
    "sync.networkUnavailable", "sync.networkUnavailableDetail" -> stringResource(R.string.outbox_reason_network)
    "sync.unknownOp" -> stringResource(R.string.outbox_reason_unknown_op, reason.params["op"] ?: "")
    "sync.unexpected" -> stringResource(R.string.outbox_reason_unexpected, reason.params["error"] ?: "")
    "legacy.text" -> reason.params["text"] ?: stringResource(R.string.outbox_reason_other, reason.code)
    else -> stringResource(R.string.outbox_reason_other, reason.code)
  }
}
