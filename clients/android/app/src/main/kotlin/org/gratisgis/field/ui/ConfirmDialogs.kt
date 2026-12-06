// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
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

/** Asks before signing out: signing in again is a round trip to the portal, which needs a connection. */
@Composable
fun SignOutDialog(unsentEdits: Int, onConfirm: () -> Unit, onCancel: () -> Unit) {
  AlertDialog(
    onDismissRequest = onCancel,
    title = { Text(stringResource(R.string.signout_title)) },
    text = {
      Text(
        if (unsentEdits > 0) pluralStringResource(R.plurals.signout_body_unsent, unsentEdits, unsentEdits)
        else stringResource(R.string.signout_body),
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
