// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import android.graphics.Bitmap
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedCard
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonElement
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.FormChoice
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.ImageChoices

/** What the host can do for a picture: read the picture at an address no wider than a size, or say there is none. */
typealias PictureLoader = suspend (address: String?, maxEdge: Int) -> Bitmap?

private sealed interface Shown {
  data object Loading : Shown
  data object Missing : Shown
  class Ready(val image: ImageBitmap) : Shown
}

/**
 * One picture. It shows while it loads, then the picture, or, when there is none to show (no connection and not kept
 * on the phone, refused, too big, not a picture), a line saying so. Nothing the person answers depends on it.
 */
@Composable
internal fun PictureBox(
  address: String?,
  /** What a screen reader says for the picture; null when the words beside it already say it. */
  description: String?,
  maxEdge: Int,
  load: PictureLoader,
  tag: String,
  fill: ContentScale,
  modifier: Modifier = Modifier,
) {
  val shown by produceState<Shown>(Shown.Loading, address, maxEdge) {
    value = load(address, maxEdge)?.let { Shown.Ready(it.asImageBitmap()) } ?: Shown.Missing
  }
  Box(modifier = modifier.testTag(tag), contentAlignment = Alignment.Center) {
    when (val s = shown) {
      Shown.Loading -> {
        val loading = stringResource(R.string.form_picture_loading)
        CircularProgressIndicator(Modifier.size(24.dp).semantics { contentDescription = loading }.testTag("$tag.loading"))
      }
      Shown.Missing -> Text(
        stringResource(R.string.form_picture_unavailable),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        textAlign = TextAlign.Center,
        modifier = Modifier.padding(8.dp).testTag("$tag.missing"),
      )
      is Shown.Ready -> Image(
        bitmap = s.image,
        contentDescription = description,
        contentScale = fill,
        modifier = Modifier.matchParentSize().testTag("$tag.ready"),
      )
    }
  }
}

/** A picture with an optional caption under it. No answer. The alternate text is the author's, else the label. */
@Composable
internal fun ImageDisplayQuestion(q: FormQuestion, path: String, load: PictureLoader) {
  Column(modifier = Modifier.fillMaxWidth().testTag("form.input.$path"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
    if (q.label.isNotBlank()) Text(q.label, style = questionLabelStyle())
    PictureBox(
      address = q.imageUrl,
      // The label is read above the picture already, so it is not read again as the picture's name.
      description = q.alt?.takeIf { it.isNotBlank() && it != q.label },
      maxEdge = DISPLAY_EDGE,
      load = load,
      tag = "form.image.picture.$path",
      fill = ContentScale.Fit,
      modifier = Modifier.fillMaxWidth().heightIn(min = 64.dp),
    )
    q.caption?.takeIf { it.isNotBlank() }?.let {
      Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.testTag("form.image.caption.$path"))
    }
  }
}

/**
 * An image choice, as on the web: a grid of tiles, each a picture and its label. Single choice stores the value and
 * taps again to clear; multiple stores a list. The tile reads as selected or not to a screen reader. A held value that
 * is not a choice any more is listed under the grid so it can be taken out.
 */
@Composable
internal fun ImageChoiceQuestion(
  q: FormQuestion,
  path: String,
  label: String,
  stored: JsonElement?,
  enabled: Boolean,
  load: PictureLoader,
  onChange: (JsonElement?) -> Unit,
) {
  val held = ImageChoices.held(q, stored)
  val role = if (q.multi) Role.Checkbox else Role.RadioButton
  Column(modifier = Modifier.fillMaxWidth().testTag("form.input.$path"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text(label, style = questionLabelStyle())
    // Two tiles to a row; a lazy grid cannot sit inside the form's own scroll.
    for (row in q.choices.chunked(2)) {
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
        for (c in row) {
          // Keyed by value, so a tile's state follows its choice; two choices may share a label.
          key(c.value) {
            ChoiceTile(q, path, c, c.value in held, enabled, role, load, Modifier.weight(1f)) { onChange(ImageChoices.tap(q, held, c.value)) }
          }
        }
        if (row.size == 1) Spacer(Modifier.weight(1f))
      }
    }
    for (v in ImageChoices.removed(q, held)) {
      key(v) {
        val remove = stringResource(R.string.form_image_choice_remove)
        Row(
          modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("form.image.removed.$path.$v"),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          Text(v, modifier = Modifier.weight(1f))
          Text(stringResource(R.string.form_image_choice_removed), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.error)
          if (enabled) {
            TextButton(
              onClick = { onChange(ImageChoices.without(q, held, v)) },
              modifier = Modifier.semantics { contentDescription = "$remove: $v" }.testTag("form.image.remove.$path.$v"),
            ) { Text("\u2715") }
          }
        }
      }
    }
  }
}

@Composable
private fun ChoiceTile(
  q: FormQuestion,
  path: String,
  c: FormChoice,
  selected: Boolean,
  enabled: Boolean,
  role: Role,
  load: PictureLoader,
  modifier: Modifier,
  onClick: () -> Unit,
) {
  val border = if (selected) BorderStroke(3.dp, MaterialTheme.colorScheme.primary) else BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant)
  OutlinedCard(
    border = border,
    modifier = modifier.selectable(selected = selected, enabled = enabled, role = role, onClick = onClick).testTag("form.image.tile.$path.${c.value}"),
  ) {
    PictureBox(
      address = c.imageUrl,
      // The tile reads its label; the picture adds only what the author wrote that says something else.
      description = c.alt?.takeIf { it.isNotBlank() && it != c.label },
      maxEdge = TILE_EDGE,
      load = load,
      tag = "form.image.picture.$path.${c.value}",
      fill = ContentScale.Crop,
      modifier = Modifier.fillMaxWidth().aspectRatio(4f / 3f),
    )
    Row(
      modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 8.dp),
      horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      // A tick as well as the border, so the selection does not rest on colour alone. A screen reader already hears
      // "selected", so the tick itself is hidden from it.
      if (selected) Text("\u2713", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.clearAndSetSemantics {})
      Text(c.label, style = MaterialTheme.typography.bodyMedium)
    }
  }
}

internal const val DISPLAY_EDGE = 1600
internal const val TILE_EDGE = 600
