// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp

/** One tappable card per saved portal: its name, address and the account last used there. Shared by the sign-in and account screens. */
@Composable
fun SavedPortalCards(
  portals: List<SavedPortal>,
  onPick: (SavedPortal) -> Unit,
  onForget: ((SavedPortal) -> Unit)? = null,
) {
  Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
    portals.forEach { p ->
      val host = p.url.substringAfter("://").trimEnd('/')
      Card(
        Modifier.fillMaxWidth().testTag("saved.portal.$host").clickable(role = Role.Button) { onPick(p) },
      ) {
        Row(
          Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 12.dp, top = 8.dp, bottom = 8.dp, end = if (onForget == null) 12.dp else 4.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          Column(Modifier.weight(1f)) {
            Text(p.name?.takeIf { it.isNotBlank() } ?: host, style = MaterialTheme.typography.titleSmall)
            Text(host, style = MaterialTheme.typography.bodySmall)
            p.username?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
          }
          if (onForget != null) {
            TextButton(onClick = { onForget(p) }, modifier = Modifier.testTag("saved.forget.$host")) {
              Text(stringResource(R.string.account_portal_forget))
            }
          }
        }
      }
    }
  }
}
