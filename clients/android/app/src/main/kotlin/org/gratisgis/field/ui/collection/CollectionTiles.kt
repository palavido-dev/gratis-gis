// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.collection

import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.FieldIcon
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.Spacing

/**
 * One tile on a collection page. [onClick] makes it a button: it gets a chevron and says where it goes
 * ([hint]); without it the tile is only information and looks like it. [value] is the big count, [detail] a line
 * under the title, and [attention] a small word in the warning colour when something needs the person.
 */
internal data class TileSpec(
  val title: String,
  @DrawableRes val icon: Int,
  val tag: String,
  val value: String? = null,
  val detail: String? = null,
  val attention: String? = null,
  val hint: String? = null,
  val onClick: (() -> Unit)? = null,
  /** What a screen reader says for the whole tile; built by the caller so the count and the state are in it. */
  val description: String,
)

/** From this font scale up the tiles stack in one column, so a title never has to be cut to fit a half-width tile. */
private const val STACK_FROM_FONT_SCALE = 1.3f

@Composable
internal fun TileGrid(tiles: List<TileSpec>, modifier: Modifier = Modifier) {
  val columns = if (LocalDensity.current.fontScale >= STACK_FROM_FONT_SCALE) 1 else 2
  Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Spacing.s12)) {
    tiles.chunked(columns).forEach { row ->
      Row(
        Modifier.fillMaxWidth().height(IntrinsicSize.Min),
        horizontalArrangement = Arrangement.spacedBy(Spacing.s12),
      ) {
        row.forEach { Tile(it, Modifier.weight(1f).fillMaxHeight()) }
        // An odd tile out keeps the width of the others instead of stretching across the page.
        repeat(columns - row.size) { Spacer(Modifier.weight(1f)) }
      }
    }
  }
}

/** A full-width tile for what is on the phone: information only. */
@Composable
internal fun WideTile(spec: TileSpec, modifier: Modifier = Modifier) {
  Tile(spec, modifier.fillMaxWidth())
}

@Composable
private fun Tile(spec: TileSpec, modifier: Modifier = Modifier) {
  val c = Contour.colors
  val tappable = spec.onClick != null
  val press = if (spec.onClick != null) {
    Modifier.clickable(onClickLabel = spec.hint, role = Role.Button, onClick = spec.onClick)
  } else {
    Modifier
  }
  Surface(
    modifier = modifier
      .heightIn(min = 112.dp)
      .then(press)
      .semantics(mergeDescendants = true) { contentDescription = spec.description }
      .testTag(spec.tag),
    shape = MaterialTheme.shapes.medium,
    color = c.surface1,
    border = BorderStroke(1.dp, if (spec.attention != null) c.warn else c.border),
  ) {
    Column(
      Modifier.fillMaxWidth().padding(Spacing.s12),
      verticalArrangement = Arrangement.spacedBy(Spacing.s8),
    ) {
      Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.SpaceBetween) {
        FieldIcon(spec.icon, null, tint = if (tappable || spec.value == null) c.accent else c.muted)
        if (tappable) FieldIcon(FieldIcons.chevronRight, null, tint = c.muted)
      }
      if (spec.value != null) {
        Text(spec.value, style = MaterialTheme.typography.headlineMedium, color = if (spec.value == "0") c.muted else c.ink)
      }
      Text(spec.title, style = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.SemiBold), color = c.ink)
      spec.detail?.let { Text(it, style = MaterialTheme.typography.bodyMedium, color = c.muted) }
      spec.attention?.let { Text(it, style = MaterialTheme.typography.labelLarge.copy(fontWeight = FontWeight.SemiBold), color = c.warn) }
    }
  }
}
