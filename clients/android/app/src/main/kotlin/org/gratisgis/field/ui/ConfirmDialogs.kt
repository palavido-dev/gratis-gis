// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.foundation.layout.Row
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import org.gratisgis.field.R

/** Asks before a placed feature, its answers and its photos are thrown away. */
@Composable
fun DiscardDraftDialog(photoCount: Int, onConfirm: () -> Unit, onCancel: () -> Unit) {
  AlertDialog(
    onDismissRequest = onCancel,
    title = { Text(stringResource(R.string.discard_title)) },
    text = {
      Text(
        if (photoCount > 0) pluralStringResource(R.plurals.discard_body_photos, photoCount, photoCount)
        else stringResource(R.string.discard_body_no_photos),
      )
    },
    confirmButton = {
      TextButton(onClick = onConfirm, modifier = Modifier.testTag("discard.confirm")) {
        Text(stringResource(R.string.collection_draft_discard))
      }
    },
    dismissButton = {
      TextButton(onClick = onCancel, modifier = Modifier.testTag("discard.cancel")) {
        Text(stringResource(R.string.dialog_cancel))
      }
    },
    modifier = Modifier.testTag("discard.dialog"),
  )
}

/**
 * The phone could not write the draft when the person left the form. Nothing is closed: they can try again, stay, or leave
 * and lose what they typed since the last save, which is asked once more before it happens.
 */
@Composable
fun DraftNotSavedDialogs(onRetry: () -> Unit, onStay: () -> Unit, onLeave: () -> Unit) {
  var confirming by remember { mutableStateOf(false) }
  if (confirming) {
    AlertDialog(
      onDismissRequest = { confirming = false },
      title = { Text(stringResource(R.string.draft_save_leave_confirm_title)) },
      text = { Text(stringResource(R.string.draft_save_leave_confirm_body)) },
      confirmButton = {
        TextButton(onClick = onLeave, modifier = Modifier.testTag("draft.leave.confirm")) { Text(stringResource(R.string.draft_save_leave)) }
      },
      dismissButton = {
        TextButton(onClick = { confirming = false }, modifier = Modifier.testTag("draft.leave.back")) { Text(stringResource(R.string.draft_save_stay)) }
      },
    )
    return
  }
  AlertDialog(
    onDismissRequest = onStay,
    title = { Text(stringResource(R.string.draft_save_failed_title)) },
    text = { Text(stringResource(R.string.draft_save_failed_body)) },
    confirmButton = {
      TextButton(onClick = onRetry, modifier = Modifier.testTag("draft.retry")) { Text(stringResource(R.string.draft_save_retry)) }
    },
    dismissButton = {
      Row {
        TextButton(onClick = { confirming = true }, modifier = Modifier.testTag("draft.leave")) { Text(stringResource(R.string.draft_save_leave)) }
        TextButton(onClick = onStay, modifier = Modifier.testTag("draft.stay")) { Text(stringResource(R.string.draft_save_stay)) }
      }
    },
    modifier = Modifier.testTag("draft.failed.dialog"),
  )
}

/** Asks before signing out: signing in again is a round trip to the portal, which needs a connection. */
@Composable
fun SignOutDialog(unsentEdits: Int, onConfirm: () -> Unit, onCancel: () -> Unit, drafts: Int = 0) {
  AlertDialog(
    onDismissRequest = onCancel,
    title = { Text(stringResource(R.string.signout_title)) },
    text = {
      Text(
        (
          if (unsentEdits > 0) pluralStringResource(R.plurals.signout_body_unsent, unsentEdits, unsentEdits)
          else stringResource(R.string.signout_body)
          ) + if (drafts > 0) " " + pluralStringResource(R.plurals.signout_drafts, drafts, drafts) else "",
      )
    },
    confirmButton = {
      TextButton(onClick = onConfirm, modifier = Modifier.testTag("signout.confirm")) {
        Text(stringResource(R.string.collections_sign_out))
      }
    },
    dismissButton = {
      TextButton(onClick = onCancel, modifier = Modifier.testTag("signout.cancel")) {
        Text(stringResource(R.string.dialog_cancel))
      }
    },
    modifier = Modifier.testTag("signout.dialog"),
  )
}

/** Asks before the changes made to an existing feature in its edit form are thrown away. */
@Composable
fun DiscardEditDialog(onConfirm: () -> Unit, onCancel: () -> Unit) {
  AlertDialog(
    onDismissRequest = onCancel,
    title = { Text(stringResource(R.string.edit_discard_title)) },
    text = { Text(stringResource(R.string.edit_discard_body)) },
    confirmButton = {
      TextButton(onClick = onConfirm, modifier = Modifier.testTag("edit.discard.confirm")) {
        Text(stringResource(R.string.collection_draft_discard))
      }
    },
    dismissButton = {
      TextButton(onClick = onCancel, modifier = Modifier.testTag("edit.discard.cancel")) {
        Text(stringResource(R.string.edit_discard_keep))
      }
    },
    modifier = Modifier.testTag("edit.discard.dialog"),
  )
}

/**
 * Asks which parent a placed record belongs to when its location does not decide it: the point is in
 * no parent, in several, or it moved out of its parent. Never guesses. [currentLabel] is the parent the
 * record has now; with it, a "moved" point can keep that parent.
 */
@Composable
fun ParentChoiceDialog(
  parentName: String,
  choice: org.gratisgis.field.feature.sync.ParentChoice,
  currentLabel: String?,
  onPick: (org.gratisgis.field.feature.sync.ParentCandidate) -> Unit,
  onKeepCurrent: () -> Unit,
  onCancel: () -> Unit,
) {
  val moved = choice.reason == org.gratisgis.field.feature.sync.ParentChoiceReason.Moved
  AlertDialog(
    onDismissRequest = onCancel,
    title = { Text(stringResource(R.string.parent_choice_title, parentName)) },
    text = {
      androidx.compose.foundation.layout.Column {
        Text(
          when (choice.reason) {
            org.gratisgis.field.feature.sync.ParentChoiceReason.Several -> stringResource(R.string.parent_choice_several, parentName)
            org.gratisgis.field.feature.sync.ParentChoiceReason.Moved -> stringResource(R.string.parent_choice_moved, parentName)
            org.gratisgis.field.feature.sync.ParentChoiceReason.None -> stringResource(R.string.parent_choice_none, parentName)
          },
        )
        choice.candidates.forEach { c ->
          TextButton(onClick = { onPick(c) }, modifier = Modifier.testTag("parentChoice.pick")) {
            val name = if (moved) stringResource(R.string.parent_choice_now_inside, c.label) else c.label
            val distance = c.distanceM
            Text(if (distance != null) "$name (${org.gratisgis.field.feature.sync.ParentChoices.distanceMetres(distance)})" else name)
          }
        }
      }
    },
    confirmButton = {
      if (moved) {
        TextButton(onClick = onKeepCurrent, modifier = Modifier.testTag("parentChoice.keep")) {
          Text(if (currentLabel != null) stringResource(R.string.parent_choice_keep, currentLabel) else stringResource(R.string.parent_choice_keep_current))
        }
      }
    },
    dismissButton = {
      TextButton(onClick = onCancel, modifier = Modifier.testTag("parentChoice.back")) {
        Text(stringResource(R.string.parent_choice_back))
      }
    },
    modifier = Modifier.testTag("parentChoice.dialog"),
  )
}

/**
 * A draft that cannot open its form because its layer is not on this phone. Either the collection was taken off the phone
 * (the draft is kept; the download brings it back) or the owner removed the layer (downloading again will not help).
 */
@Composable
fun DraftNeedsDownloadDialog(online: Boolean, layerGone: Boolean = false, onDownload: () -> Unit, onDismiss: () -> Unit) {
  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text(stringResource(if (layerGone) R.string.draft_layer_gone_title else R.string.draft_needs_download_title)) },
    text = {
      Text(
        stringResource(
          when {
            layerGone -> R.string.draft_layer_gone_body
            online -> R.string.draft_needs_download_body
            else -> R.string.draft_needs_download_offline
          },
        ),
      )
    },
    confirmButton = {
      if (online && !layerGone) {
        TextButton(onClick = onDownload, modifier = Modifier.testTag("draft.download.confirm")) {
          Text(stringResource(R.string.draft_needs_download_action))
        }
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss, modifier = Modifier.testTag("draft.download.dismiss")) {
        Text(stringResource(R.string.dialog_cancel))
      }
    },
    modifier = Modifier.testTag("draft.download.dialog"),
  )
}
