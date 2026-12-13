// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.gratisgis.field.core.design.Spacing

private fun css(text: String?, fallback: Color): Color =
  text?.let { runCatching { Color(android.graphics.Color.parseColor(it.trim())) }.getOrNull() } ?: fallback

/** One legend mark in the layer's geometry: a dot, a stripe or a square. A null colour is the dashed "other" mark. */
@Composable
internal fun LegendMark(kind: GeometryKind, color: String?, modifier: Modifier = Modifier) {
  val fill = css(color, MaterialTheme.colorScheme.outline)
  val edge = if (color == null) MaterialTheme.colorScheme.outline else Color.Black.copy(alpha = 0.2f)
  when (kind) {
    GeometryKind.Point -> Row(modifier.size(14.dp).background(fill, CircleShape).border(BorderStroke(1.dp, edge), CircleShape)) {}
    GeometryKind.Line -> Row(modifier.width(16.dp).height(4.dp).background(fill, RoundedCornerShape(2.dp))) {}
    GeometryKind.Polygon ->
      Row(modifier.size(14.dp).background(fill, RoundedCornerShape(2.dp)).border(BorderStroke(1.dp, edge), RoundedCornerShape(2.dp))) {}
  }
}

/** The mark that leads a layer's name: its one symbol, or for a classed layer the first few class colours side by side. */
@Composable
internal fun LayerLeadMark(spec: MapLayerSpec, legend: LayerLegend, modifier: Modifier = Modifier) {
  if (legend.classes.isEmpty()) {
    LegendMark(spec.kind, spec.paint.swatchColor(spec.kind), modifier)
  } else {
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(1.dp)) {
      legend.classes.filter { it.color != null }.take(3).forEach {
        Row(Modifier.width(5.dp).height(14.dp).background(css(it.color, Color.Gray), RoundedCornerShape(1.dp))) {}
      }
    }
  }
}

/** A classed layer's classes under its name, one row each; a long list folds behind "Show all". */
@Composable
internal fun LayerLegendRows(spec: MapLayerSpec, legend: LayerLegend, modifier: Modifier = Modifier) {
  if (legend.classes.isEmpty()) return
  var all by rememberSaveable(spec.id) { mutableStateOf(false) }
  val folded = legend.classes.size > LayerLegend.COLLAPSED_ROWS + 1
  val shown = if (folded && !all) legend.classes.take(LayerLegend.COLLAPSED_ROWS) else legend.classes
  val other = spec.paint.swatchColor(spec.kind)
  Column(modifier.padding(bottom = Spacing.s8).testTag("map.layer_legend.${spec.layerKey}"), verticalArrangement = Arrangement.spacedBy(Spacing.s4)) {
    legend.field?.let {
      Text(
        stringResource(R.string.map_legend_by, it).uppercase(),
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
    }
    shown.forEach { c ->
      Row(Modifier.heightIn(min = 24.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        LegendMark(spec.kind, c.color ?: other)
        Text(c.label, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
    }
    if (folded) {
      Text(
        if (all) stringResource(R.string.map_legend_show_fewer) else stringResource(R.string.map_legend_show_all, legend.classes.size),
        style = MaterialTheme.typography.labelLarge,
        color = MaterialTheme.colorScheme.primary,
        modifier = Modifier.heightIn(min = 40.dp).clickable { all = !all }.padding(vertical = Spacing.s8).testTag("map.layer_legend_toggle.${spec.layerKey}"),
      )
    }
  }
}
