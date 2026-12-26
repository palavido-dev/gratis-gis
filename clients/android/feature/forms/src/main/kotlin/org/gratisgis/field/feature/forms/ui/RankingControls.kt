// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.RankingOrder

/**
 * A ranking question, as on the web: the choices the person has ranked in order (each can move up, move down or be
 * taken out), and the ones not ranked yet, which are added at the end. The answer is the ranked values in order.
 * There is no drag: a thumb uses the arrows, and so does a screen reader.
 */
@Composable
internal fun RankingQuestion(q: FormQuestion, path: String, label: String, stored: List<String>, enabled: Boolean, onChange: (List<String>) -> Unit) {
  val ranked = RankingOrder.of(q, stored)
  val left = q.choices.filter { it.value !in ranked }
  fun nameOf(v: String) = q.choices.firstOrNull { it.value == v }?.label ?: v
  val up = stringResource(R.string.form_rank_up)
  val down = stringResource(R.string.form_rank_down)
  val out = stringResource(R.string.form_rank_remove)
  val context = LocalContext.current
  val view = LocalView.current
  // After a move nothing on screen says where the item went, so it is said: "Beta, 2 of 4".
  fun moveTo(v: String, to: Int) {
    val next = RankingOrder.move(ranked, ranked.indexOf(v), to)
    if (next == ranked) return
    onChange(next)
    view.announceForAccessibility(context.getString(R.string.form_rank_moved, nameOf(v), next.indexOf(v) + 1, next.size))
  }
  Column(modifier = Modifier.testTag("form.input.$path")) {
    Text(label, style = questionLabelStyle())
    Text(stringResource(R.string.form_ranked), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 4.dp))
    if (ranked.isEmpty()) {
      Text(stringResource(R.string.form_ranking_empty), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(vertical = 8.dp).testTag("form.rank.empty.$path"))
    }
    ranked.forEachIndexed { i, v ->
      // Keyed by value (kept without repeats), so the focus and the row's state follow the item when it moves.
      key(v) {
      Row(
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("form.rank.item.$path.$v"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
      ) {
        Text("${i + 1}.", modifier = Modifier.padding(end = 4.dp).testTag("form.rank.number.$path.$v"))
        Text(nameOf(v), modifier = Modifier.weight(1f))
        if (!RankingOrder.isChoice(q, v)) {
          Text(stringResource(R.string.form_rank_removed), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("form.rank.removed.$path.$v"))
        }
        if (enabled) {
          TextButton(
            onClick = { moveTo(v, i - 1) }, enabled = i > 0,
            modifier = Modifier.semantics { contentDescription = "$up: ${nameOf(v)}" }.testTag("form.rank.up.$path.$v"),
          ) { Text("\u25B2") }
          TextButton(
            onClick = { moveTo(v, i + 1) }, enabled = i < ranked.size - 1,
            modifier = Modifier.semantics { contentDescription = "$down: ${nameOf(v)}" }.testTag("form.rank.down.$path.$v"),
          ) { Text("\u25BC") }
          TextButton(
            onClick = { onChange(RankingOrder.remove(ranked, v)) },
            modifier = Modifier.semantics { contentDescription = "$out: ${nameOf(v)}" }.testTag("form.rank.remove.$path.$v"),
          ) { Text("\u2715") }
        }
      }
      }
    }
    if (left.isNotEmpty()) {
      Text(stringResource(R.string.form_ranking_available), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 8.dp))
      val full = ranked.size >= RankingOrder.cap(q)
      for (c in left) {
        OutlinedButton(
          onClick = { onChange(RankingOrder.add(q, ranked, c.value)) },
          enabled = enabled && !full,
          modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(top = 4.dp).testTag("form.rank.add.$path.${c.value}"),
        ) { Text(c.label) }
      }
    }
  }
}
