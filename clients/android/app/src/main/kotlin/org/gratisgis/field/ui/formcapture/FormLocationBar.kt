// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import java.util.Locale
import org.gratisgis.field.R
import org.gratisgis.field.core.design.ContourMono
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.feature.map.LatLon

/**
 * The Location bar at the top of the form in its sheet, as the web field app has it: where the
 * record is now, and for a point two ways to move it. "Update Point" puts it where the pin is (the
 * map's centre, which the person can still pan); "Use my location" puts it at the GPS fix.
 * Lines and polygons say how many vertices they have and how long or large they are; after a move,
 * Undo puts the point back.
 */
@Composable
fun FormLocationBar(
  vertices: List<LatLon>,
  isPoint: Boolean,
  fixAccuracyM: Double?,
  canUseLocation: Boolean,
  onUpdatePoint: () -> Unit,
  onUseMyLocation: () -> Unit,
  modifier: Modifier = Modifier,
  /** A line's length or a polygon's area, said after the vertex count; null for a point. */
  size: String? = null,
  /** Puts the point back where it was before the last move; null when there is nothing to undo. */
  onUndo: (() -> Unit)? = null,
) {
  Column(modifier.fillMaxWidth().padding(horizontal = Spacing.s16, vertical = Spacing.s8), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
    val text = when {
      vertices.isEmpty() -> stringResource(R.string.location_bar_not_set)
      isPoint -> String.format(Locale.US, "%.6f, %.6f", vertices.first().lat, vertices.first().lon)
      else -> pluralStringResource(R.plurals.location_bar_vertices, vertices.size, vertices.size) + (size?.let { " · $it" } ?: "")
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text(text, style = ContourMono, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(1f).testTag("form.location.text"))
      if (onUndo != null) {
        TextButton(onClick = onUndo, modifier = Modifier.heightIn(min = Spacing.touchTarget).testTag("form.location.undo")) {
          Text(stringResource(R.string.location_bar_undo))
        }
      }
    }
    if (isPoint) {
      // Only until the point is placed, so the bar does not grow once there is a record to work on.
      if (vertices.isEmpty()) Text(
        stringResource(R.string.location_bar_tap_hint),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.testTag("form.location.tap_hint"),
      )
      Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), verticalAlignment = Alignment.CenterVertically) {
        OutlinedButton(
          onClick = onUpdatePoint,
          modifier = Modifier.weight(1f).heightIn(min = Spacing.touchTarget).testTag("form.location.update"),
        ) { Text(stringResource(R.string.location_bar_update_point), maxLines = 1) }
        OutlinedButton(
          onClick = onUseMyLocation,
          enabled = canUseLocation,
          modifier = Modifier.weight(1f).heightIn(min = Spacing.touchTarget).testTag("form.location.gps"),
        ) {
          Text(
            if (fixAccuracyM != null) stringResource(R.string.location_bar_use_location_accuracy, String.format(Locale.getDefault(), "%.1f", fixAccuracyM))
            else stringResource(R.string.location_bar_use_location),
            maxLines = 1,
          )
        }
      }
    }
  }
}
