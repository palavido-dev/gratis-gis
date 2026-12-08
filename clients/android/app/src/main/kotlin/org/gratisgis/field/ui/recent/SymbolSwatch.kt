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

/** A CSS colour (`#rrggbb`, `#rgb` or `rgba(r,g,b,a)`) as a Compose colour, null when it does not read. */
internal fun cssColor(text: String): Color? {
  val t = text.trim()
  runCatching { return Color(android.graphics.Color.parseColor(t)) }
  val m = Regex("^rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)\\s*(?:,\\s*([0-9.]+)\\s*)?\\)$").find(t) ?: return null
  val (r, g, b) = (1..3).map { (m.groupValues[it].toIntOrNull() ?: return null).coerceIn(0, 255) }
  val a = m.groupValues[4].toFloatOrNull()?.coerceIn(0f, 1f) ?: 1f
  return Color(r / 255f, g / 255f, b / 255f, a)
}

/** The record's map symbol, small: the dot, line or shape in the colours the map draws it in. */
@Composable
fun SymbolSwatch(symbol: RecordSymbol?, modifier: Modifier = Modifier) {
  val fallback = Color(0xFF8A8F98)
  val color = symbol?.let { cssColor(it.color) } ?: fallback
  val stroke = symbol?.let { cssColor(it.strokeColor) } ?: Color.White
  val fillAlpha = (symbol?.fillOpacity ?: 1.0).toFloat().coerceIn(0.15f, 1f)
  Canvas(modifier.size(28.dp)) {
    val w = size.width
    when (symbol?.kind ?: GeometryKind.Point) {
      GeometryKind.Point -> {
        drawCircle(stroke, radius = w * 0.42f)
        drawCircle(color, radius = w * 0.42f - 2.5.dp.toPx())
      }
      GeometryKind.Line -> {
        val y = size.height / 2
        drawLine(color, Offset(w * 0.1f, y + 5.dp.toPx()), Offset(w * 0.9f, y - 5.dp.toPx()), strokeWidth = 4.dp.toPx(), cap = StrokeCap.Round)
      }
      GeometryKind.Polygon -> {
        val inset = w * 0.12f
        val box = Size(w - inset * 2, size.height - inset * 2)
        val corner = CornerRadius(4.dp.toPx())
        drawRoundRect(color.copy(alpha = color.alpha * fillAlpha), Offset(inset, inset), box, corner)
        drawRoundRect(stroke, Offset(inset, inset), box, corner, style = Stroke(2.dp.toPx()))
      }
    }
  }
}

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
