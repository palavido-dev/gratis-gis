// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import android.provider.Settings
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ColorMatrix
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.imageResource
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlin.math.max
import kotlin.math.min
import org.gratisgis.field.R

/** The entry screen teal, used in light and dark alike: the picture and its wash do not follow the phone's theme. */
internal val EntryTeal = Color(0xFF0B6E69)
internal val EntryTrack = Color(0xFF5EEAD4)

/** True when the person turned animations off in the phone's settings (Reduce Motion): everything is drawn still. */
@Composable
internal fun rememberReduceMotion(): Boolean {
  val resolver = LocalContext.current.contentResolver
  return remember { Settings.Global.getFloat(resolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }
}

/**
 * Where the picture sits: scaled so it always fills the screen (never stretched), then moved so the river that carries
 * the track lands in the top third, clear of the logo, the name and the buttons. Image fractions in, pixels out.
 */
internal class EntryFrame(width: Float, height: Float, imageW: Int, imageH: Int) {
  private val scale = max(width / imageW, height / imageH) * 1.25f
  val drawW = imageW * scale
  val drawH = imageH * scale
  // Image point (ANCHOR_X, ANCHOR_Y) goes to 95% across and 8% down; then clamped so no edge shows.
  val x0 = (width * 0.95f - ANCHOR_X * drawW).coerceIn(width - drawW, 0f)
  val y0 = (height * 0.08f - ANCHOR_Y * drawH).coerceIn(height - drawH, 0f)
  fun point(fx: Float, fy: Float) = Offset(x0 + fx * drawW, y0 + fy * drawH)

  companion object {
    const val ANCHOR_X = 0.838f
    const val ANCHOR_Y = 0.245f
  }
}

/** A channel of the delta in the picture, from the edge of the frame in to where the river widens (fractions of the image). */
private val TrackPoints = listOf(
  0.455f to 0.245f, 0.452f to 0.255f, 0.454f to 0.264f, 0.464f to 0.272f,
  0.482f to 0.278f, 0.501f to 0.286f, 0.518f to 0.295f, 0.522f to 0.302f,
  0.515f to 0.308f, 0.513f to 0.316f, 0.521f to 0.325f, 0.529f to 0.335f,
  0.539f to 0.344f, 0.554f to 0.352f, 0.566f to 0.361f, 0.565f to 0.371f,
  0.554f to 0.381f, 0.547f to 0.389f, 0.556f to 0.394f, 0.575f to 0.393f,
  0.595f to 0.389f, 0.615f to 0.384f, 0.634f to 0.380f, 0.646f to 0.383f,
  0.646f to 0.391f, 0.637f to 0.401f, 0.628f to 0.410f, 0.624f to 0.420f,
  0.622f to 0.430f, 0.627f to 0.438f, 0.642f to 0.440f, 0.662f to 0.437f,
  0.682f to 0.432f, 0.702f to 0.427f, 0.719f to 0.428f, 0.728f to 0.435f,
  0.735f to 0.445f, 0.749f to 0.452f, 0.768f to 0.457f, 0.788f to 0.462f,
  0.805f to 0.469f, 0.815f to 0.478f, 0.816f to 0.488f, 0.815f to 0.498f,
  0.810f to 0.508f, 0.804f to 0.517f, 0.800f to 0.527f, 0.800f to 0.537f,
  0.804f to 0.547f, 0.816f to 0.556f, 0.831f to 0.562f, 0.838f to 0.565f,
)

private fun smoothPath(points: List<Offset>): Path {
  val path = Path()
  path.moveTo(points[0].x, points[0].y)
  for (i in 0 until points.size - 1) {
    val p0 = points[max(i - 1, 0)]
    val p1 = points[i]
    val p2 = points[i + 1]
    val p3 = points[min(i + 2, points.size - 1)]
    // Catmull-Rom to a cubic Bezier.
    path.cubicTo(
      p1.x + (p2.x - p0.x) / 6f, p1.y + (p2.y - p0.y) / 6f,
      p2.x - (p3.x - p1.x) / 6f, p2.y - (p3.y - p1.y) / 6f,
      p2.x, p2.y,
    )
  }
  return path
}

/**
 * The picture behind the sign-in screen: a public-domain USGS NAIP aerial photo of the Wax Lake Delta (Louisiana),
 * washed in the brand teal, with a track drawing itself along one of its channels. The photo is bundled, so it shows
 * with no connection.
 */
@Composable
fun EntryBackdrop(modifier: Modifier = Modifier) {
  val image: ImageBitmap = ImageBitmap.imageResource(R.drawable.entry_aerial)
  val reduce = rememberReduceMotion()
  var target by remember { mutableFloatStateOf(if (reduce) 1f else 0f) }
  LaunchedEffect(Unit) { target = 1f }
  val progress by animateFloatAsState(target, tween(if (reduce) 0 else 2600, delayMillis = if (reduce) 0 else 500, easing = FastOutSlowInEasing), label = "track")
  val gray = remember { ColorFilter.colorMatrix(ColorMatrix().apply { setToSaturation(0.3f) }) }
  Canvas(modifier.fillMaxSize()) {
    val frame = EntryFrame(size.width, size.height, image.width, image.height)
    drawImage(
      image,
      dstOffset = IntOffset(frame.x0.toInt(), frame.y0.toInt()),
      dstSize = IntSize(frame.drawW.toInt() + 1, frame.drawH.toInt() + 1),
      colorFilter = gray,
    )
    drawRect(
      Brush.verticalGradient(
        0f to Color(0xFF064E49).copy(alpha = 0.50f),
        0.55f to Color(0xFF085C56).copy(alpha = 0.58f),
        1f to Color(0xFF04322F).copy(alpha = 0.88f),
      ),
    )
    val pts = TrackPoints.map { frame.point(it.first, it.second) }
    val path = smoothPath(pts)
    val measure = PathMeasure().apply { setPath(path, false) }
    val drawn = Path()
    measure.getSegment(0f, measure.length * progress, drawn, true)
    drawPath(drawn, EntryTrack.copy(alpha = 0.9f), style = Stroke(3.dp.toPx(), cap = StrokeCap.Round))
    if (progress >= 0.999f) {
      val end = pts.last()
      drawCircle(EntryTrack.copy(alpha = 0.25f), 14.dp.toPx(), end)
      drawCircle(EntryTrack, 6.dp.toPx(), end)
    }
  }
}

/**
 * Rings that ripple out of the logo like a GPS fix and fade before they reach the name. Drawn behind the logo and past its
 * edges (no clipping), so it can sit in a scrolling column. Still, a single faint ring, under Reduce Motion.
 */
@Composable
fun Modifier.gpsPulse(): Modifier {
  val reduce = rememberReduceMotion()
  val t by if (reduce) remember { mutableFloatStateOf(0.35f) } else rememberInfiniteTransition(label = "pulse").animateFloat(
    0f, 1f, infiniteRepeatable(tween(3600, easing = LinearEasing), RepeatMode.Restart), label = "t",
  )
  return drawBehind {
    val center = Offset(size.width / 2f, size.height / 2f)
    val start = size.minDimension / 2f
    val reach = start + 46.dp.toPx()
    val rings = if (reduce) 1 else 3
    for (i in 0 until rings) {
      val p = if (reduce) t else (t + i / 3f) % 1f
      val radius = start + (reach - start) * p
      val alpha = (1f - p).let { it * it } * 0.7f
      drawCircle(EntryTrack.copy(alpha = alpha), radius, center, style = Stroke(2.dp.toPx()))
    }
  }
}
