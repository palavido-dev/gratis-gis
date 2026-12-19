// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.recent

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.RecordSymbol

/** "All" plus one chip per layer, for a list whose rows come from more than one layer. Shown only then. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun LayerFilterChips(
  layers: List<Pair<String, String>>,
  selected: String?,
  onSelect: (String?) -> Unit,
  modifier: Modifier = Modifier,
) {
  if (layers.size < 2) return
  LazyRow(
    modifier.padding(vertical = Spacing.s8).testTag("recent.layer_filter"),
    contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = Spacing.gutter),
    horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
  ) {
    item(key = "all") {
      FilterChip(selected = selected == null, onClick = { onSelect(null) }, label = { Text(stringResource(R.string.submissions_filter_all)) })
    }
    items(layers.size, key = { layers[it].first }) { i ->
      val (id, label) = layers[i]
      FilterChip(selected = selected == id, onClick = { onSelect(if (selected == id) null else id) }, label = { Text(label, maxLines = 1) })
    }
  }
}
