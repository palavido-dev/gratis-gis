// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.QuestionKind

/** A tap target a thumb or a glove can hit. */
private val ScaleHeight = 48.dp

/** A number as a person reads it: `4`, not `4.0`; `2.5` as it is. */
internal fun scaleNumberText(v: Double): String = java.math.BigDecimal.valueOf(v).stripTrailingZeros().toPlainString()

/**
 * A range slider (the portal's `slider`). It shows no value until the person touches it, so an unanswered
 * question is not mistaken for an answer of the minimum. The value snaps to the author's step.
 */
@Composable
internal fun SliderQuestion(q: FormQuestion, path: String, label: String, value: Double?, enabled: Boolean, onChange: (Double?) -> Unit) {
  val lo = q.min ?: 0.0
  val hi = (q.max ?: 100.0).let { if (it > lo) it else lo + 1.0 }
  val step = (q.step ?: 1.0).takeIf { it > 0.0 } ?: 1.0
  fun snap(v: Double): Double {
    val s = lo + Math.round((v - lo) / step) * step
    return Math.round(s.coerceIn(lo, hi) * 1_000_000.0) / 1_000_000.0
  }
  // What the thumb shows while it is dragged; the answer is stored when the finger lifts.
  var pos by remember(path, value) { mutableStateOf(value ?: lo) }
  var dragging by remember(path) { mutableStateOf(false) }
  val shown = value != null || dragging
  Column(modifier = Modifier.testTag("form.input.$path")) {
    Text(label, style = questionLabelStyle())
    Text(
      if (shown) scaleNumberText(pos) else stringResource(R.string.form_slider_unanswered),
      style = MaterialTheme.typography.titleMedium,
      color = if (shown) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
      modifier = Modifier.padding(top = 4.dp).testTag("form.slider.value.$path"),
    )
    Slider(
      value = pos.toFloat(),
      onValueChange = {
        dragging = true
        pos = snap(it.toDouble())
      },
      onValueChangeFinished = {
        dragging = false
        onChange(pos)
      },
      valueRange = lo.toFloat()..hi.toFloat(),
      enabled = enabled,
      modifier = Modifier.fillMaxWidth().heightIn(min = ScaleHeight).testTag("form.slider.$path").semantics { contentDescription = label },
    )
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
      Text(scaleNumberText(lo), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
      Text(scaleNumberText(hi), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    if (value != null && enabled) ClearButton(path) { onChange(null) }
  }
}

/** A row of stars, hearts or thumbs. Tap the third to give three. */
@Composable
internal fun RatingQuestion(q: FormQuestion, path: String, label: String, value: Double?, enabled: Boolean, onChange: (Double?) -> Unit) {
  val max = (q.max?.toInt() ?: 5).coerceIn(1, 10)
  val cur = value?.toInt() ?: 0
  val glyph = when (q.shape) {
    "heart" -> "\u2665"
    "thumb" -> "\uD83D\uDC4D"
    else -> "\u2605"
  }
  Column(modifier = Modifier.testTag("form.input.$path")) {
    Text(label, style = questionLabelStyle())
    Row(Modifier.horizontalScroll(rememberScrollState())) {
      for (n in 1..max) {
        val on = n <= cur
        val desc = stringResource(R.string.form_scale_point, n, max)
        Box(
          modifier = Modifier
            .size(ScaleHeight)
            .selectable(selected = n == cur, enabled = enabled, role = Role.RadioButton, onClick = { onChange(n.toDouble()) })
            .semantics { contentDescription = desc }
            .testTag("form.rating.$path.$n"),
          contentAlignment = Alignment.Center,
        ) {
          Text(
            glyph,
            fontSize = 28.sp,
            color = if (on) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.alpha(if (on) 1f else 0.4f),
          )
        }
      }
    }
    if (value != null && enabled) ClearButton(path) { onChange(null) }
  }
}

/**
 * A likert row (1 to the author's number of points, a word at each end) or an NPS scale (0 to 10). A long scale
 * wraps onto a second row, so each button stays wide enough for a thumb.
 */
@Composable
internal fun ScaleQuestion(q: FormQuestion, path: String, label: String, value: Double?, enabled: Boolean, onChange: (Double?) -> Unit) {
  val nps = q.kind == QuestionKind.NPS
  val values = if (nps) (0..10).toList() else (1..(q.points ?: 5).coerceIn(2, 11)).toList()
  val perRow = if (values.size <= 7) values.size else (values.size + 1) / 2
  val selected = value?.toInt()
  val left = q.leftLabel ?: if (nps) stringResource(R.string.form_nps_low) else null
  val right = q.rightLabel ?: if (nps) stringResource(R.string.form_nps_high) else null
  Column(modifier = Modifier.testTag("form.input.$path"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text(label, style = questionLabelStyle())
    q.caption?.takeIf { nps }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
    for (rowValues in values.chunked(perRow)) {
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        for (n in rowValues) {
          val on = n == selected
          val shape = MaterialTheme.shapes.small
          val desc = stringResource(R.string.form_scale_point, n, values.last())
          Box(
            modifier = Modifier
              .weight(1f)
              .heightIn(min = ScaleHeight)
              .clip(shape)
              .background(if (on) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.surface)
              .border(1.dp, if (on) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant, shape)
              .selectable(selected = on, enabled = enabled, role = Role.RadioButton, onClick = { onChange(n.toDouble()) })
              .semantics { contentDescription = desc }
              .testTag("form.scale.$path.$n"),
            contentAlignment = Alignment.Center,
          ) {
            Text(
              n.toString(),
              color = if (on) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurface,
              fontWeight = if (on) FontWeight.SemiBold else FontWeight.Normal,
            )
          }
        }
        // A short last row keeps the buttons the same width as the row above.
        repeat(perRow - rowValues.size) { Spacer(Modifier.weight(1f)) }
      }
    }
    if (left != null || right != null || q.centerLabel != null) {
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(left.orEmpty(), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(1f))
        q.centerLabel?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
        Text(
          right.orEmpty(),
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.weight(1f),
          textAlign = androidx.compose.ui.text.style.TextAlign.End,
        )
      }
    }
    if (value != null && enabled) ClearButton(path) { onChange(null) }
  }
}
