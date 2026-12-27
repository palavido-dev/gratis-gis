// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas as AndroidCanvas
import android.graphics.Paint
import android.graphics.Path as AndroidPath
import android.graphics.Rect
import android.util.Base64
import android.util.Log
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.io.ByteArrayOutputStream
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.FormQuestion
import org.gratisgis.field.core.engine.OversizedInline
import org.gratisgis.field.feature.forms.model.SketchBudget
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.math.roundToInt

/** Strokes as fractions (0 to 1) of the canvas, each stroke a flat list x0, y0, x1, y1, ... so a size change keeps them in place. */
internal typealias Strokes = List<List<Float>>

private val INK = Color(0xFF111827)

/** The most numbers (two per point) kept in saved instance state: about 160 KB. */
private const val SKETCH_LOG = "Sketch"
private const val MAX_SAVED_FLOATS = 40_000

/** A move closer than this many pixels to the last point is dropped: it adds nothing to the line and only grows the drawing. */
private const val MIN_STEP_PX = 1.5f

/**
 * The strokes of drawings in progress, owned by the form screen's view model so a rotation never loses them, however long
 * the drawing is. Saved instance state (capped, see [MAX_SAVED_FLOATS]) is only for when Android ends the whole app.
 */
class SketchDrafts {
  private val held = HashMap<String, MutableState<Strokes>>()

  internal fun has(path: String): Boolean = held.containsKey(path)

  /** The live strokes for [path]; a new one starts from [initial]. */
  internal fun stateFor(path: String, initial: Strokes): MutableState<Strokes> = held.getOrPut(path) { mutableStateOf(initial) }

  /** Starts [path] with these strokes (fractions of the canvas, a flat x, y list per stroke); for tests of a long drawing. */
  fun hold(path: String, strokes: List<List<Float>>) {
    held[path] = mutableStateOf(strokes)
  }

  /** Every drawing in progress is let go: the record was sent, so no stroke may carry over to the next one. */
  fun clear() {
    held.clear()
  }

  /** The drawing is saved or given up: nothing is kept for it. */
  fun drop(path: String) {
    held.remove(path)
  }
}

/** How long a drawing waits for the author's picture before it can be drawn on without it. */
internal const val PICTURE_WAIT_MS = 12_000L

/** Strokes survive a rotation: one flat array, a NaN pair ending each stroke. */
private val StrokesSaver = Saver<MutableState<Strokes>, FloatArray>(
  save = { state ->
    // Android keeps the whole activity's saved state to about 1 MB; past this a drawing is not put there (a rotation still
    // keeps it in [SketchDrafts]) rather than risking a crash that would lose more.
    if (state.value.sumOf { it.size + 2 } > MAX_SAVED_FLOATS) return@Saver FloatArray(0)
    val out = ArrayList<Float>()
    for (stroke in state.value) {
      out.addAll(stroke)
      out.add(Float.NaN)
      out.add(Float.NaN)
    }
    out.toFloatArray()
  },
  restore = { flat ->
    val strokes = ArrayList<List<Float>>()
    var cur = ArrayList<Float>()
    var i = 0
    while (i + 1 < flat.size) {
      if (flat[i].isNaN()) {
        strokes.add(cur)
        cur = ArrayList()
      } else {
        cur.add(flat[i])
        cur.add(flat[i + 1])
      }
      i += 2
    }
    mutableStateOf<Strokes>(strokes)
  },
)

/** Turns strokes (over an optional picture) into the data URL that is saved, and a saved data URL back into a picture. */
internal object SketchRender {
  fun render(width: Int, aspect: Double, background: Bitmap?, fitBackground: Boolean, strokes: Strokes, jpeg: Boolean): String {
    val height = (width / aspect).roundToInt().coerceAtLeast(1)
    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    try {
      val canvas = AndroidCanvas(bitmap)
      // A JPEG has no see-through, so a drawing saved that way is on white; a PNG keeps what is not drawn clear.
      if (jpeg) canvas.drawColor(android.graphics.Color.WHITE)
      // The author's picture is stretched under the strokes, as the web does; a saved drawing keeps its own shape.
      background?.let {
        val r = if (fitBackground) SketchBudget.fit(it.width, it.height, width, height) else intArrayOf(0, 0, width, height)
        canvas.drawBitmap(it, null, Rect(r[0], r[1], r[0] + r[2], r[1] + r[3]), Paint(Paint.FILTER_BITMAP_FLAG))
      }
      val pen = SketchBudget.penWidth(width.toFloat())
      val line = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = INK.toArgb()
        style = Paint.Style.STROKE
        strokeWidth = pen
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
      }
      val dot = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = INK.toArgb(); style = Paint.Style.FILL }
      for (stroke in strokes) {
        if (stroke.size < 2) continue
        if (stroke.size == 2) {
          canvas.drawCircle(stroke[0] * width, stroke[1] * height, pen / 2f, dot)
        } else {
          val path = AndroidPath()
          path.moveTo(stroke[0] * width, stroke[1] * height)
          var i = 2
          while (i + 1 < stroke.size) {
            path.lineTo(stroke[i] * width, stroke[i + 1] * height)
            i += 2
          }
          canvas.drawPath(path, line)
        }
      }
      val out = ByteArrayOutputStream()
      bitmap.compress(if (jpeg) Bitmap.CompressFormat.JPEG else Bitmap.CompressFormat.PNG, 85, out)
      return "data:image/${if (jpeg) "jpeg" else "png"};base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    } finally {
      bitmap.recycle()
    }
  }

  /** The picture inside a saved data URL, read size first and refused past 40 million pixels; null when it is not a picture. */
  fun decode(dataUrl: String, maxWidth: Int): Bitmap? {
    val comma = dataUrl.indexOf(',')
    if (!dataUrl.startsWith("data:image/") || comma < 0) return null
    val bytes = try {
      Base64.decode(dataUrl.substring(comma + 1), Base64.DEFAULT)
    } catch (e: IllegalArgumentException) {
      return null
    }
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0 || bounds.outWidth.toLong() * bounds.outHeight > 40_000_000L) return null
    var sample = 1
    while (bounds.outWidth / (sample * 2) >= maxWidth) sample *= 2
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
  }
}

/**
 * A sketch, as on the web: the answer is one picture as a data URL (see [SketchBudget] for what is saved and the limits).
 * The question shows the saved drawing (or says there is none) with Draw / Edit and Clear. Drawing happens on a full
 * screen of its own with Undo, Clear and Done; Back asks before dropping strokes that were not saved. Nothing is encoded
 * until Done, and opening the screen and leaving without drawing saves nothing, so the stored picture is kept as it was.
 * A saved drawing the phone cannot read is never drawn over: it can only be left as it is or cleared.
 */
@Composable
fun SketchQuestion(
  q: FormQuestion,
  path: String,
  label: String,
  stored: JsonElement?,
  enabled: Boolean,
  /** The inline pictures the whole record holds, in characters; this sketch's own are taken off before the limits apply. */
  recordChars: Int,
  load: PictureLoader,
  drafts: SketchDrafts,
  onChange: (JsonElement?) -> Unit,
) {
  val answer = (stored as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotBlank() }
  val aspect = SketchBudget.aspect(q.aspectRatio)
  // A sketch from the web too big for this phone is only a stand-in here: the portal still has the picture. It is shown as
  // such, can be cleared (asking first) but not drawn over, and the stand-in is never sent (see OversizedInline).
  val tooLarge = OversizedInline.isMarker(stored)
  var settled by remember(answer) { mutableStateOf(false) }
  val picture by produceState<Bitmap?>(null, answer) {
    value = answer?.takeIf { !tooLarge }?.let { withContext(Dispatchers.Default) { SketchRender.decode(it, DISPLAY_EDGE) } }
    settled = true
  }
  // A saved drawing that could not be read cannot be edited, because the new strokes would replace it with nothing.
  val unreadable = answer != null && settled && picture == null && !tooLarge
  var open by rememberSaveable { mutableStateOf(false) }
  var askClear by remember { mutableStateOf(false) }
  Column(modifier = Modifier.fillMaxWidth().testTag("form.input.$path"), verticalArrangement = Arrangement.spacedBy(8.dp)) {
    Text(label, style = questionLabelStyle())
    Box(
      contentAlignment = Alignment.Center,
      modifier = Modifier
        .fillMaxWidth()
        .aspectRatio(aspect.toFloat())
        .border(BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant))
        .testTag("form.sketch.preview.$path"),
    ) {
      val shown = picture
      val description = stringResource(R.string.form_sketch_desc)
      when {
        // Fitted, not stretched: the author may have changed the shape since this was drawn.
        shown != null -> Image(
          bitmap = shown.asImageBitmap(),
          contentDescription = description,
          contentScale = ContentScale.Fit,
          modifier = Modifier.fillMaxSize().testTag("form.sketch.picture.$path"),
        )
        tooLarge -> Text(
          stringResource(R.string.form_sketch_too_large_here),
          style = MaterialTheme.typography.bodyMedium,
          modifier = Modifier.testTag("form.sketch.too_large.$path"),
        )
        answer != null -> Text(description, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("form.sketch.picture.$path"))
        else -> Text(
          stringResource(R.string.form_sketch_empty),
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.testTag("form.sketch.empty.$path"),
        )
      }
    }
    if (unreadable) {
      Text(
        stringResource(R.string.form_sketch_cannot_edit),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.testTag("form.sketch.cannot_edit.$path"),
      )
    }
    if (enabled) {
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        if (!unreadable && !tooLarge && (answer == null || settled)) {
          Button(onClick = { open = true }, modifier = Modifier.testTag("form.sketch.open.$path")) {
            Text(stringResource(if (answer == null) R.string.form_sketch_draw else R.string.form_sketch_edit))
          }
        }
        if (answer != null) {
          TextButton(onClick = { askClear = true }, modifier = Modifier.testTag("form.sketch.clear.$path")) {
            Text(stringResource(R.string.form_sketch_clear))
          }
        }
      }
    }
  }
  if (askClear) {
    AlertDialog(
      onDismissRequest = { askClear = false },
      title = { Text(stringResource(R.string.form_sketch_clear_title)) },
      // A drawing this phone cannot show is deleted on the portal without being seen: the question says so.
      text = { Text(stringResource(if (tooLarge) R.string.form_sketch_clear_too_large_body else R.string.form_sketch_clear_body), modifier = Modifier.testTag("form.sketch.clear_body.$path")) },
      confirmButton = {
        TextButton(onClick = { askClear = false; onChange(null) }, modifier = Modifier.testTag("form.sketch.clear_confirm.$path")) {
          Text(stringResource(R.string.form_sketch_clear))
        }
      },
      dismissButton = {
        TextButton(onClick = { askClear = false }, modifier = Modifier.testTag("form.sketch.clear_cancel.$path")) {
          Text(stringResource(R.string.form_sketch_keep_it))
        }
      },
    )
  }
  if (open && enabled && !unreadable) {
    SketchDrawing(
      q = q,
      path = path,
      aspect = aspect,
      answer = answer,
      otherChars = (recordChars - (answer?.length ?: 0)).coerceAtLeast(0),
      oneMax = SketchBudget.oneMaxFor(q.maxBytes),
      load = load,
      drafts = drafts,
      onSave = { url ->
        drafts.drop(path)
        onChange(JsonPrimitive(url))
        open = false
      },
      onClose = { drafts.drop(path); open = false },
    )
  }
}

@Composable
private fun SketchDrawing(
  q: FormQuestion,
  path: String,
  aspect: Double,
  answer: String?,
  otherChars: Int,
  oneMax: Int,
  load: PictureLoader,
  drafts: SketchDrafts,
  onSave: (String) -> Unit,
  onClose: () -> Unit,
) {
  val saved = rememberSaveable(saver = StrokesSaver) { mutableStateOf<Strokes>(emptyList()) }
  // Set while the strokes are too many to keep across the app being ended; if the app was ended, they are gone.
  var tooManyToKeep by rememberSaveable { mutableStateOf(false) }
  val lostAfterKill = remember { tooManyToKeep && !drafts.has(path) }
  val strokes = drafts.stateFor(path, saved.value)
  SideEffect {
    saved.value = strokes.value
    tooManyToKeep = strokes.value.sumOf { it.size + 2 } > MAX_SAVED_FLOATS
  }
  var busy by remember { mutableStateOf(false) }
  var askDiscard by rememberSaveable { mutableStateOf(false) }
  var refusal by remember { mutableStateOf<SketchBudget.Outcome?>(null) }
  val scope = rememberCoroutineScope()
  // What the new strokes go on: the saved drawing when this is a second go, else the author's picture, else nothing.
  // Nothing can be drawn or saved until this has settled, or Done could save the new strokes alone over the old drawing.
  var settled by remember(answer, q.backgroundImageUrl) { mutableStateOf(false) }
  val background by produceState<Bitmap?>(null, answer, q.backgroundImageUrl) {
    value = if (answer != null) {
      withContext(Dispatchers.Default) { SketchRender.decode(answer, 1600) }
    } else {
      // Never wait on a slow or silent server for long: past this the drawing goes ahead without the picture.
      q.backgroundImageUrl?.let { withTimeoutOrNull(PICTURE_WAIT_MS) { load(it, 1600) } }
    }
    settled = true
  }
  // A saved drawing that cannot be read is never drawn over (the question does not offer it; this guards a race).
  val unreadable = answer != null && settled && background == null
  val ready = settled && !unreadable
  // A JPEG, or a picture behind it, is what lets a drawing be saved as a JPEG; a plain line sketch stays a PNG.
  val photoBehind = q.backgroundImageUrl != null || answer?.startsWith("data:image/jpeg") == true
  fun requestClose() {
    if (strokes.value.isNotEmpty()) askDiscard = true else onClose()
  }
  fun done() {
    val drawn = strokes.value
    if (drawn.isEmpty()) {
      onClose()
      return
    }
    busy = true
    // Counts and sizes only, never the picture or the strokes themselves.
    Log.d(SKETCH_LOG, "Done: ${drawn.size} strokes, background=${background != null}, otherChars=$otherChars, oneMax=$oneMax")
    scope.launch {
      val bg = background
      val fit = answer != null
      val started = System.currentTimeMillis()
      // A picture that cannot be made is told to the person, and the strokes stay: the error is never swallowed, and
      // Done is never left spinning.
      val out = try {
        withContext(Dispatchers.Default) {
          SketchBudget.export(photoBehind, otherChars, oneMax = oneMax) { width, jpeg ->
            val t = System.currentTimeMillis()
            SketchRender.render(width, aspect, bg, fit, drawn, jpeg).also {
              Log.d(SKETCH_LOG, "Made a picture: width=$width jpeg=$jpeg chars=${it.length} in ${System.currentTimeMillis() - t} ms")
            }
          }
        }
      } catch (e: CancellationException) {
        throw e
      } catch (e: Throwable) {
        Log.w(SKETCH_LOG, "The picture could not be made: ${e.javaClass.simpleName}")
        SketchBudget.Outcome.Failed
      }
      Log.d(SKETCH_LOG, "Done finished in ${System.currentTimeMillis() - started} ms: ${out.javaClass.simpleName}")
      busy = false
      if (out is SketchBudget.Outcome.Saved) onSave(out.dataUrl) else refusal = out
    }
  }
  Dialog(
    onDismissRequest = { requestClose() },
    properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnClickOutside = false),
  ) {
    Surface(modifier = Modifier.fillMaxSize()) {
      Column(modifier = Modifier.fillMaxSize().padding(12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        // Two rows, so that Done always has room: with Discard, Undo last stroke, Clear and Done in one row, a 360 dp wide
        // phone (or a longer word in another language, or a large font) left Done squeezed to nothing, and the drawing
        // could not be saved. Done is measured first and never gives way; the words around it are what wrap.
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.SpaceBetween,
          modifier = Modifier.fillMaxWidth(),
        ) {
          TextButton(onClick = { requestClose() }, modifier = Modifier.weight(1f, fill = false).testTag("form.sketch.back.$path")) {
            Text(stringResource(R.string.form_sketch_discard))
          }
          Button(onClick = { done() }, enabled = ready && !busy, modifier = Modifier.testTag("form.sketch.done.$path")) {
            if (busy) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp) else Text(stringResource(R.string.form_sketch_done))
          }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp), modifier = Modifier.fillMaxWidth()) {
          TextButton(
            onClick = { strokes.value = strokes.value.dropLast(1) },
            enabled = strokes.value.isNotEmpty() && !busy,
            modifier = Modifier.weight(1f, fill = false).testTag("form.sketch.undo.$path"),
          ) { Text(stringResource(R.string.form_sketch_undo)) }
          TextButton(
            onClick = { strokes.value = emptyList() },
            enabled = strokes.value.isNotEmpty() && !busy,
            modifier = Modifier.testTag("form.sketch.clear_strokes.$path"),
          ) { Text(stringResource(R.string.form_sketch_clear)) }
        }
        if (unreadable) {
          Text(
            stringResource(R.string.form_sketch_cannot_edit),
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.testTag("form.sketch.cannot_edit_open.$path"),
          )
        }
        if (lostAfterKill && strokes.value.isEmpty()) {
          Text(
            stringResource(R.string.form_sketch_lost),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
            modifier = Modifier.testTag("form.sketch.lost.$path"),
          )
        }
        if (answer == null && q.backgroundImageUrl != null && background == null && settled) {
          Text(
            stringResource(R.string.form_sketch_background_missing),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.testTag("form.sketch.background_missing.$path"),
          )
        }
        // Strokes are fractions of the canvas from its left edge, so the canvas is never mirrored.
        CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
          DrawingCanvas(path, aspect, background, answer != null, ready, strokes)
        }
      }
    }
  }
  if (askDiscard) {
    AlertDialog(
      onDismissRequest = { askDiscard = false },
      title = { Text(stringResource(R.string.form_sketch_discard_title)) },
      text = { Text(stringResource(R.string.form_sketch_discard_body)) },
      confirmButton = {
        TextButton(onClick = { askDiscard = false; onClose() }, modifier = Modifier.testTag("form.sketch.discard.$path")) {
          Text(stringResource(R.string.form_sketch_discard))
        }
      },
      dismissButton = {
        TextButton(onClick = { askDiscard = false }, modifier = Modifier.testTag("form.sketch.keep.$path")) {
          Text(stringResource(R.string.form_sketch_keep))
        }
      },
    )
  }
  refusal?.let { why ->
    AlertDialog(
      onDismissRequest = { refusal = null },
      text = {
        Text(
          stringResource(
            when (why) {
              SketchBudget.Outcome.RecordFull -> R.string.form_sketch_record_full
              SketchBudget.Outcome.Failed -> R.string.form_sketch_failed
              else -> R.string.form_sketch_too_detailed
            },
          ),
          modifier = Modifier.testTag("form.sketch.refused.$path"),
        )
      },
      // The strokes stay as they were; Keep drawing only closes this message.
      confirmButton = { OutlinedButton(onClick = { refusal = null }, modifier = Modifier.testTag("form.sketch.refused_keep.$path")) { Text(stringResource(R.string.form_sketch_keep)) } },
      dismissButton = { TextButton(onClick = { refusal = null; onClose() }) { Text(stringResource(R.string.form_sketch_discard)) } },
    )
  }
}

@Composable
private fun DrawingCanvas(path: String, aspect: Double, background: Bitmap?, fitBackground: Boolean, ready: Boolean, strokes: MutableState<Strokes>) {
  var size by remember { mutableStateOf(IntSize.Zero) }
  val description = stringResource(R.string.form_sketch_canvas)
  Box(
    modifier = Modifier
      .fillMaxWidth()
      .aspectRatio(aspect.toFloat())
      .background(Color.White)
      .border(BorderStroke(1.dp, MaterialTheme.colorScheme.outline))
      .onSizeChanged { size = it }
      .semantics { contentDescription = description }
      .testTag("form.sketch.canvas.$path")
      .pointerInputStrokes(strokes, ready),
  ) {
    Canvas(Modifier.fillMaxSize()) {
      background?.let {
        val r = if (fitBackground) SketchBudget.fit(it.width, it.height, this.size.width.roundToInt(), this.size.height.roundToInt())
        else intArrayOf(0, 0, this.size.width.roundToInt(), this.size.height.roundToInt())
        drawImage(it.asImageBitmap(), dstOffset = IntOffset(r[0], r[1]), dstSize = IntSize(r[2], r[3]))
      }
      val pen = SketchBudget.penWidth(this.size.width)
      for (stroke in strokes.value) {
        if (stroke.size < 2) continue
        if (stroke.size == 2) {
          drawCircle(INK, radius = pen / 2f, center = Offset(stroke[0] * this.size.width, stroke[1] * this.size.height))
        } else {
          val p = Path()
          p.moveTo(stroke[0] * this.size.width, stroke[1] * this.size.height)
          var i = 2
          while (i + 1 < stroke.size) {
            p.lineTo(stroke[i] * this.size.width, stroke[i + 1] * this.size.height)
            i += 2
          }
          drawPath(p, INK, style = Stroke(width = pen, cap = StrokeCap.Round, join = StrokeJoin.Round))
        }
      }
    }
  }
}

/**
 * One finger down starts a stroke, each move adds a point (the touch is consumed, so the form behind never scrolls), lifting
 * ends it. A move less than [MIN_STEP_PX] from the last point is dropped. Nothing is drawn until [ready].
 */
private fun Modifier.pointerInputStrokes(strokes: MutableState<Strokes>, ready: Boolean): Modifier = this.then(
  Modifier.pointerInput(ready) {
    if (!ready) return@pointerInput
    awaitEachGesture {
      val down = awaitFirstDown(requireUnconsumed = false)
      fun fx(o: Offset) = (o.x / size.width.coerceAtLeast(1)).coerceIn(0f, 1f)
      fun fy(o: Offset) = (o.y / size.height.coerceAtLeast(1)).coerceIn(0f, 1f)
      strokes.value = strokes.value + listOf(listOf(fx(down.position), fy(down.position)))
      down.consume()
      var last = down.position
      while (true) {
        val event = awaitPointerEvent()
        val change = event.changes.firstOrNull { it.id == down.id } ?: break
        if (!change.pressed) break
        if (change.positionChanged()) {
          if ((change.position - last).getDistance() >= MIN_STEP_PX) {
            val now = strokes.value
            strokes.value = now.dropLast(1) + listOf(now.last() + listOf(fx(change.position), fy(change.position)))
            last = change.position
          }
          change.consume()
        }
      }
    }
  },
)
