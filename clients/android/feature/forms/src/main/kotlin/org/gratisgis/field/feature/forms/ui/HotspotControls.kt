// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt
import kotlinx.serialization.json.JsonElement
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.feature.forms.model.HotspotPoints
import org.gratisgis.field.feature.forms.model.HotspotPoints.Point

private sealed interface HotspotPicture {
  data object Loading : HotspotPicture
  data object Missing : HotspotPicture
  class Ready(val image: ImageBitmap, val aspect: Float) : HotspotPicture
}

/** How far a screen reader's move action nudges a point: a twentieth of the picture. */
private const val NUDGE = 0.05

/**
 * An image hotspot, as on the web: tap the picture to place a point, numbered in the order placed. A single point is
 * replaced by the next tap; with more allowed a tap adds one and the oldest goes past the limit. Phone extras that change
 * nothing about what is stored: a placed point can be dragged to fine-tune it (a finger hides its target), the last point
 * can be undone, and a screen reader gets move and remove actions on each point and an add-at-the-centre action on the
 * picture. The question cannot be answered without its picture, so with none a line says how to get it; a draft still
 * saves, and an optional hotspot is simply left blank.
 */
@Composable
fun HotspotQuestion(
  q: FormQuestion,
  path: String,
  label: String,
  stored: JsonElement?,
  enabled: Boolean,
  load: PictureLoader,
  onChange: (JsonElement?) -> Unit,
) {
  val points = HotspotPoints.read(stored)
  val max = HotspotPoints.limit(q)
  val picture by produceState<HotspotPicture>(HotspotPicture.Loading, q.imageUrl) {
    value = load(q.imageUrl, DISPLAY_EDGE)?.let { HotspotPicture.Ready(it.asImageBitmap(), it.width.toFloat() / it.height.coerceAtLeast(1)) }
      ?: HotspotPicture.Missing
  }
  fun set(next: List<Point>) = onChange(HotspotPoints.toAnswer(next))
  Column(modifier = Modifier.fillMaxWidth().testTag("form.input.$path"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text(label, style = questionLabelStyle())
    when (val shown = picture) {
      HotspotPicture.Loading -> {
        val loading = stringResource(R.string.form_picture_loading)
        CircularProgressIndicator(Modifier.size(24.dp).semantics { contentDescription = loading })
      }
      HotspotPicture.Missing -> Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth().testTag("form.hotspot.missing.$path")) {
        Text(stringResource(R.string.form_picture_unavailable), style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.Center)
        Text(
          stringResource(R.string.form_hotspot_needs_picture),
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          textAlign = TextAlign.Center,
          modifier = Modifier.padding(top = 4.dp),
        )
      }
      is HotspotPicture.Ready -> HotspotPictureBox(q, path, label, shown, points, enabled, ::set) { x, y -> set(HotspotPoints.place(q, points, x, y)) }
    }
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
      val count = stringResource(
        if (max == 1) R.string.form_hotspot_count_one else R.string.form_hotspot_count_other,
        points.size,
        max,
      )
      Text(count, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.weight(1f).testTag("form.hotspot.count.$path"))
      if (enabled && points.isNotEmpty()) {
        TextButton(onClick = { set(HotspotPoints.undo(points)) }, modifier = Modifier.testTag("form.hotspot.undo.$path")) { Text(stringResource(R.string.form_hotspot_undo)) }
        TextButton(onClick = { set(emptyList()) }, modifier = Modifier.testTag("form.hotspot.clear.$path")) { Text(stringResource(R.string.form_hotspot_clear)) }
      }
    }
  }
}

@Composable
private fun HotspotPictureBox(
  q: FormQuestion,
  path: String,
  label: String,
  picture: HotspotPicture.Ready,
  points: List<Point>,
  enabled: Boolean,
  set: (List<Point>) -> Unit,
  place: (Double, Double) -> Unit,
) {
  var size by remember { mutableStateOf(IntSize.Zero) }
  val placeNow by rememberUpdatedState(place)
  val addCenter = stringResource(R.string.form_hotspot_add_center)
  // The author's alternate text, else the question, as the web does.
  val description = q.alt?.takeIf { it.isNotBlank() } ?: label
  // A picture is not mirrored in a right-to-left layout, and a stored point is a fraction from the left edge,
  // so the picture box, its markers and the touches inside it are always left to right.
  CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
    Box(
      modifier = Modifier
        .fillMaxWidth()
        .aspectRatio(picture.aspect)
        .onSizeChanged { size = it }
        .testTag("form.hotspot.picture.$path")
        .semantics {
          contentDescription = description
          if (enabled) customActions = listOf(CustomAccessibilityAction(addCenter) { placeNow(0.5, 0.5); true })
        }
        .pointerInput(enabled) {
          if (enabled) detectTapGestures { at ->
            if (size.width > 0 && size.height > 0) placeNow((at.x / size.width).toDouble(), (at.y / size.height).toDouble())
          }
        },
    ) {
      Image(
        bitmap = picture.image,
        contentDescription = null,
        contentScale = ContentScale.FillBounds,
        modifier = Modifier.matchParentSize(),
      )
      if (size.width > 0 && size.height > 0) {
        points.forEachIndexed { i, p -> Marker(path, i, points, p, size, enabled, set) }
      }
    }
  }
}

@Composable
private fun Marker(path: String, index: Int, all: List<Point>, point: Point, size: IntSize, enabled: Boolean, set: (List<Point>) -> Unit) {
  val diameter = 28.dp
  val radius = with(LocalDensity.current) { (diameter / 2).toPx() }
  // While a finger drags it the marker follows the finger; the answer changes once, when it lets go.
  var drag by remember(point) { mutableStateOf<Offset?>(null) }
  val at = drag ?: Offset((point.x * size.width).toFloat(), (point.y * size.height).toFloat())
  val allNow by rememberUpdatedState(all)
  val sizeNow by rememberUpdatedState(size)
  val description = stringResource(
    R.string.form_hotspot_point, index + 1, all.size, (point.x * 100).roundToInt(), (point.y * 100).roundToInt(),
  )
  val left = stringResource(R.string.form_hotspot_move_left)
  val right = stringResource(R.string.form_hotspot_move_right)
  val up = stringResource(R.string.form_hotspot_move_up)
  val down = stringResource(R.string.form_hotspot_move_down)
  val remove = stringResource(R.string.form_hotspot_remove)
  fun nudge(dx: Double, dy: Double) = set(HotspotPoints.move(allNow, index, point.x + dx, point.y + dy))
  Box(
    contentAlignment = Alignment.Center,
    modifier = Modifier
      .offset { androidx.compose.ui.unit.IntOffset((at.x - radius).roundToInt(), (at.y - radius).roundToInt()) }
      .size(diameter)
      .background(MaterialTheme.colorScheme.primary, CircleShape)
      .testTag("form.hotspot.point.$path.${index + 1}")
      .semantics {
        contentDescription = description
        if (enabled) {
          customActions = listOf(
            CustomAccessibilityAction(left) { nudge(-NUDGE, 0.0); true },
            CustomAccessibilityAction(right) { nudge(NUDGE, 0.0); true },
            CustomAccessibilityAction(up) { nudge(0.0, -NUDGE); true },
            CustomAccessibilityAction(down) { nudge(0.0, NUDGE); true },
            CustomAccessibilityAction(remove) { set(HotspotPoints.remove(allNow, index)); true },
          )
        }
      }
      // A tap on a point does nothing, and does not reach the picture's tap handler behind it (which would place a point on
      // top of it). A touch that moves is not a tap, so the drag below still gets it.
      .pointerInput(enabled) {
        if (enabled) detectTapGestures { }
      }
      .pointerInput(enabled, index) {
        if (enabled) detectDragGestures(
          onDragStart = { drag = Offset((point.x * sizeNow.width).toFloat(), (point.y * sizeNow.height).toFloat()) },
          onDragEnd = {
            val end = drag
            drag = null
            if (end != null && sizeNow.width > 0 && sizeNow.height > 0) {
              set(HotspotPoints.move(allNow, index, (end.x / sizeNow.width).toDouble(), (end.y / sizeNow.height).toDouble()))
            }
          },
          onDragCancel = { drag = null },
        ) { change, delta ->
          // The point takes the touch, so the form behind it does not scroll while it is dragged.
          change.consume()
          drag = (drag ?: Offset.Zero) + delta
        }
      },
  ) {
    // The number is part of the description a screen reader reads, so it is not read again.
    Text("${index + 1}", color = MaterialTheme.colorScheme.onPrimary, style = MaterialTheme.typography.labelMedium, modifier = Modifier.clearAndSetSemantics {})
  }
}
