// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas as AndroidCanvas
import android.graphics.Color as AndroidColor
import android.graphics.Paint
import android.graphics.Path as AndroidPath
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.AnswerCodec
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.Locale

/** A captured file the form shows: what the host knows about one blob id. */
data class BlobInfo(
  val name: String,
  val mimeType: String,
  val sizeBytes: Long,
  /** Where the bytes are on this device. */
  val filePath: String,
)

/** A photo, signature, audio clip or file for one question: its files, a remove button each, and the add button. */
@Composable
internal fun BlobQuestion(
  path: String,
  label: String,
  blobIds: List<String>,
  blobs: Map<String, BlobInfo>,
  enabled: Boolean,
  /** Which tag family the rows use: `photo` keeps the camera lane's tags, the rest use `blob`. */
  tagKind: String,
  emptyText: String,
  countText: String,
  addText: String,
  onAdd: () -> Unit,
  onRemove: (String) -> Unit,
  /** Draw a picture for an image file; audio and other files get their name instead. */
  showImages: Boolean,
  /** A second way to add (the photo question's "From gallery"); null for none. */
  secondaryText: String? = null,
  onSecondary: () -> Unit = {},
  /** The question already holds its cap: both add buttons are off. */
  full: Boolean = false,
  /** Whether a held file can be taken off; defaults to [enabled]. A draft's held photos stay removable when adding is off. */
  canRemove: Boolean = enabled,
  /** False leaves out the add buttons altogether (not just disabled). */
  showAdd: Boolean = true,
) {
  // A wet or dirty screen makes phantom touches, so a delete asks first.
  var discarding by remember(path) { mutableStateOf<String?>(null) }
  discarding?.let { b ->
    ConfirmDiscardDialog(
      title = stringResource(R.string.form_discard_title),
      message = stringResource(R.string.form_discard_message),
      confirmText = stringResource(R.string.form_discard_confirm),
      confirmTag = "form.$tagKind.discard.confirm.$path",
      keepTag = "form.$tagKind.discard.keep.$path",
      onConfirm = { discarding = null; onRemove(b) },
      onKeep = { discarding = null },
    )
  }
  Column(modifier = Modifier.testTag("form.input.$path"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
    if (label.isNotEmpty()) Text(label, style = questionLabelStyle())
    if (blobIds.isEmpty()) {
      Text(emptyText, style = MaterialTheme.typography.bodySmall)
    } else {
      Text(countText, style = MaterialTheme.typography.bodySmall)
      if (showImages) {
        Row(
          modifier = Modifier.horizontalScroll(rememberScrollState()),
          horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
          for (b in blobIds) {
            Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.testTag("form.$tagKind.$path.$b")) {
              BlobThumbnail(b, blobs[b])
              if (canRemove) TextButton(
                onClick = { discarding = b },
                modifier = Modifier.heightIn(min = 48.dp).testTag("form.$tagKind.remove.$path.$b"),
              ) { Text(stringResource(R.string.form_remove_photo)) }
            }
          }
        }
      } else {
        for (b in blobIds) {
          val info = blobs[b]
          Row(
            modifier = Modifier.fillMaxWidth().testTag("form.$tagKind.$path.$b"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
          ) {
            if (info != null && info.mimeType.startsWith("video/")) VideoStill(info.filePath)
            Text(
              info?.let { "${it.name} (${sizeText(it.sizeBytes)})" } ?: b.take(8),
              style = MaterialTheme.typography.bodyMedium,
              modifier = Modifier.weight(1f),
            )
            if (canRemove) TextButton(
              onClick = { discarding = b },
              modifier = Modifier.heightIn(min = 48.dp).testTag("form.$tagKind.remove.$path.$b"),
            ) { Text(stringResource(R.string.form_remove_photo)) }
          }
        }
      }
    }
    if (showAdd) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      OutlinedButton(onClick = onAdd, enabled = enabled && !full, modifier = Modifier.heightIn(min = 56.dp).testTag("form.$tagKind.add.$path")) { Text(addText) }
      if (secondaryText != null) {
        OutlinedButton(onClick = onSecondary, enabled = enabled && !full, modifier = Modifier.heightIn(min = 56.dp).testTag("form.$tagKind.gallery.$path")) { Text(secondaryText) }
      }
    }
  }
}

/** A confirm for a delete: a wet or dirty screen makes phantom touches, so nothing is lost on one tap. */
@Composable
internal fun ConfirmDiscardDialog(
  title: String,
  message: String,
  confirmText: String,
  confirmTag: String,
  keepTag: String,
  onConfirm: () -> Unit,
  onKeep: () -> Unit,
) {
  AlertDialog(
    onDismissRequest = onKeep,
    title = { Text(title) },
    text = { Text(message) },
    confirmButton = {
      TextButton(
        onClick = onConfirm,
        colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
        modifier = Modifier.heightIn(min = 56.dp).testTag(confirmTag),
      ) { Text(confirmText) }
    },
    dismissButton = {
      TextButton(onClick = onKeep, modifier = Modifier.heightIn(min = 56.dp).testTag(keepTag)) {
        Text(stringResource(R.string.form_discard_keep))
      }
    },
  )
}

/** The picture of a stored image, or a plain tile while it loads or when it is not one. */
@Composable
internal fun BlobThumbnail(blobId: String, info: BlobInfo?) {
  val image by produceState<androidx.compose.ui.graphics.ImageBitmap?>(null, info?.filePath) {
    val file = info?.filePath
    value = if (file == null) null else withContext(Dispatchers.IO) { decodeSample(file, THUMB_EDGE) }?.asImageBitmap()
  }
  Surface(
    color = MaterialTheme.colorScheme.surfaceVariant,
    shape = MaterialTheme.shapes.small,
    modifier = Modifier.size(72.dp),
  ) {
    val img = image
    if (img != null) {
      Image(img, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.size(72.dp))
    } else {
      Box(contentAlignment = Alignment.Center) { Text(blobId.take(4), style = MaterialTheme.typography.labelSmall) }
    }
  }
}

private const val THUMB_EDGE = 144

/** A bitmap no larger than about [edge] pixels on a side, or null when the file is not an image. */
internal fun decodeSample(path: String, edge: Int): Bitmap? {
  if (!File(path).isFile) return null
  val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
  BitmapFactory.decodeFile(path, bounds)
  if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
  var sample = 1
  while (bounds.outWidth / (sample * 2) >= edge && bounds.outHeight / (sample * 2) >= edge) sample *= 2
  return BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = sample })
}

internal fun sizeText(bytes: Long): String = when {
  bytes >= 1_000_000 -> String.format(Locale.ROOT, "%.1f MB", bytes / 1_000_000.0)
  bytes >= 1_000 -> String.format(Locale.ROOT, "%d kB", bytes / 1_000)
  else -> "$bytes B"
}

/**
 * A signature: a pad to draw on, then Save. The drawing is saved as a
 * PNG attachment (the web does the same) by [onSave]; once one is
 * saved it is shown, with Clear to draw again.
 */
@Composable
internal fun SignatureQuestion(
  path: String,
  label: String,
  blobIds: List<String>,
  blobs: Map<String, BlobInfo>,
  enabled: Boolean,
  onSave: (ByteArray) -> Unit,
  onRemove: (String) -> Unit,
) {
  var clearing by remember(path) { mutableStateOf(false) }
  if (clearing) {
    ConfirmDiscardDialog(
      title = stringResource(R.string.form_signature_clear_title),
      message = stringResource(R.string.form_signature_clear_message),
      confirmText = stringResource(R.string.form_clear),
      confirmTag = "form.sign.clear.confirm.$path",
      keepTag = "form.sign.clear.keep.$path",
      onConfirm = { clearing = false; blobIds.firstOrNull()?.let(onRemove) },
      onKeep = { clearing = false },
    )
  }
  Column(modifier = Modifier.testTag("form.input.$path"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
    Text(label, style = questionLabelStyle())
    if (blobIds.isNotEmpty()) {
      val b = blobIds.first()
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Box(Modifier.testTag("form.sign.saved.$path")) { BlobThumbnail(b, blobs[b]) }
        if (enabled) TextButton(onClick = { clearing = true }, modifier = Modifier.heightIn(min = 48.dp).testTag("form.sign.redo.$path")) {
          Text(stringResource(R.string.form_clear))
        }
      }
    } else if (enabled) {
      SignaturePad(path, onSave)
    } else {
      Text(stringResource(R.string.form_no_signature), style = MaterialTheme.typography.bodySmall)
    }
  }
}

@Composable
private fun SignaturePad(path: String, onSave: (ByteArray) -> Unit) {
  var strokes by remember(path) { mutableStateOf(listOf<List<Offset>>()) }
  var size by remember(path) { mutableStateOf(IntSize.Zero) }
  val ink = MaterialTheme.colorScheme.onSurface
  val outline = MaterialTheme.colorScheme.outline
  Canvas(
    modifier = Modifier
      .fillMaxWidth()
      .height(160.dp)
      .background(MaterialTheme.colorScheme.surface)
      .border(1.dp, outline, MaterialTheme.shapes.small)
      .onSizeChanged { size = it }
      .pointerInput(path) {
        detectDragGestures(
          onDragStart = { at -> strokes = strokes + listOf(listOf(at)) },
          onDrag = { change, _ ->
            change.consume()
            if (strokes.isNotEmpty()) strokes = strokes.dropLast(1) + listOf(strokes.last() + change.position)
          },
        )
      }
      .testTag("form.sign.pad.$path"),
  ) {
    for (stroke in strokes) {
      if (stroke.size < 2) continue
      val p = Path().apply {
        moveTo(stroke.first().x, stroke.first().y)
        for (pt in stroke.drop(1)) lineTo(pt.x, pt.y)
      }
      drawPath(p, ink, style = Stroke(width = 3.dp.toPx(), cap = StrokeCap.Round))
    }
  }
  Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
    OutlinedButton(
      onClick = { strokes = emptyList() },
      enabled = strokes.isNotEmpty(),
      modifier = Modifier.testTag("form.sign.clear.$path"),
    ) { Text(stringResource(R.string.form_clear)) }
    OutlinedButton(
      onClick = {
        val png = SignaturePng.render(strokes.map { s -> s.map { it.x to it.y } }, size.width, size.height)
        if (png != null) {
          onSave(png)
          strokes = emptyList()
        }
      },
      enabled = strokes.any { it.size >= 2 },
      modifier = Modifier.testTag("form.sign.save.$path"),
    ) { Text(stringResource(R.string.form_sign_save)) }
  }
}

/** Draws strokes as black ink on white, as the PNG the server stores for a signature. */
internal object SignaturePng {
  /** Longest side of the saved picture. A signature does not need more. */
  private const val MAX_EDGE = 800

  fun render(strokes: List<List<Pair<Float, Float>>>, width: Int, height: Int): ByteArray? {
    if (width <= 0 || height <= 0 || strokes.none { it.size >= 2 }) return null
    val scale = MAX_EDGE.toFloat() / maxOf(width, height)
    val w = maxOf(1, (width * scale).toInt())
    val h = maxOf(1, (height * scale).toInt())
    val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
    val canvas = AndroidCanvas(bitmap)
    canvas.drawColor(AndroidColor.WHITE)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      color = AndroidColor.BLACK
      style = Paint.Style.STROKE
      strokeWidth = maxOf(2f, 3f * scale * 2f)
      strokeCap = Paint.Cap.ROUND
      strokeJoin = Paint.Join.ROUND
    }
    for (stroke in strokes) {
      if (stroke.size < 2) continue
      val p = AndroidPath()
      p.moveTo(stroke.first().first * scale, stroke.first().second * scale)
      for ((x, y) in stroke.drop(1)) p.lineTo(x * scale, y * scale)
      canvas.drawPath(p, paint)
    }
    return ByteArrayOutputStream().use { out ->
      check(bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)) { "PNG encode failed" }
      out.toByteArray()
    }
  }
}

/** A location: latitude and longitude boxes, and a button that fills them from the receiver. */
@Composable
internal fun GeopointQuestion(
  path: String,
  label: String,
  value: kotlinx.serialization.json.JsonElement?,
  enabled: Boolean,
  currentLocation: () -> Pair<Double, Double>?,
  onPickOnMap: (() -> Unit)? = null,
  onChange: (kotlinx.serialization.json.JsonElement?) -> Unit,
) {
  val (shownLat, shownLng) = AnswerCodec.geopointText(value)
  var lat by remember(path) { mutableStateOf(shownLat) }
  var lng by remember(path) { mutableStateOf(shownLng) }
  var noFix by remember(path) { mutableStateOf(false) }
  // Follow an answer changed from outside (the receiver button, a restored draft).
  LaunchedEffect(shownLat, shownLng) {
    if (AnswerCodec.geopoint(lat, lng) != value) {
      lat = shownLat
      lng = shownLng
    }
  }
  Column(modifier = Modifier.testTag("form.input.$path"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      OutlinedTextField(
        value = lat,
        onValueChange = {
          lat = it
          onChange(AnswerCodec.geopoint(it, lng))
        },
        label = { Text(stringResource(R.string.form_latitude)) },
        singleLine = true,
        enabled = enabled,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
        modifier = Modifier.weight(1f).testTag("form.geo.lat.$path"),
      )
      OutlinedTextField(
        value = lng,
        onValueChange = {
          lng = it
          onChange(AnswerCodec.geopoint(lat, it))
        },
        label = { Text(stringResource(R.string.form_longitude)) },
        singleLine = true,
        enabled = enabled,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
        modifier = Modifier.weight(1f).testTag("form.geo.lng.$path"),
      )
    }
    OutlinedButton(
      enabled = enabled,
      onClick = {
        val here = currentLocation()
        noFix = here == null
        if (here != null) {
          lat = here.first.toString()
          lng = here.second.toString()
          onChange(AnswerCodec.geopoint(lat, lng))
        }
      },
      modifier = Modifier.testTag("form.geo.use.$path"),
    ) { Text(stringResource(R.string.form_use_location)) }
    if (onPickOnMap != null) {
      OutlinedButton(enabled = enabled, onClick = onPickOnMap, modifier = Modifier.testTag("form.geo.map.$path")) {
        Text(stringResource(R.string.form_pick_on_map))
      }
    }
    if (noFix) {
      Text(
        stringResource(R.string.form_no_fix),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.error,
        modifier = Modifier.testTag("form.geo.nofix.$path"),
      )
    }
  }
}

/** A barcode or QR code: type it, or scan it with the camera. */
@Composable
internal fun BarcodeQuestion(
  path: String,
  label: String,
  shown: String,
  raw: String?,
  enabled: Boolean,
  onScan: () -> Unit,
  onText: (String) -> Unit,
) {
  var text by remember(path) { mutableStateOf(raw ?: shown) }
  // A scan arrives as an answer, not as typing.
  LaunchedEffect(raw, shown) { if (raw == null && text != shown) text = shown }
  Row(
    modifier = Modifier.fillMaxWidth().testTag("form.input.$path"),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    OutlinedTextField(
      value = text,
      onValueChange = {
        text = it
        onText(it)
      },
      label = { Text(label) },
      singleLine = true,
      enabled = enabled,
      modifier = Modifier.weight(1f).testTag("form.barcode.text.$path"),
    )
    OutlinedButton(onClick = onScan, enabled = enabled, modifier = Modifier.testTag("form.barcode.scan.$path")) {
      Text(stringResource(R.string.form_scan))
    }
  }
}

/** The holder key and form path for a layer's own photos; the camera module's `LAYER_ATTACHMENTS_KEY` is the same string. */
const val ATTACHMENTS_PATH = "_attachments"

/** The record's own photos (the layer's attachments), apart from any photo question. */
data class FormAttachments(
  val ids: List<String>,
  val canAdd: Boolean,
  /** Photos the record already has on the server, when known (an edit). */
  val existing: Int? = null,
  /** The ones that can be deleted here, by name. Empty offline (nobody to ask) and for a new record. */
  val existingItems: List<ExistingAttachment> = emptyList(),
  /** Delete one of [existingItems] by id, once the person confirmed. Null when deleting is not offered. */
  val onDeleteExisting: ((String) -> Unit)? = null,
)

/** A photo or file the record already has on the portal, shown in the form with a Delete. */
data class ExistingAttachment(val id: String, val name: String)

/**
 * "Photos" on a form whose layer takes attachments and that has no photo question of its own. A
 * form with one adds photos there, so this then only lists, and lets the person delete, the photos
 * the record already has. Hidden when the layer refuses attachments and none are held. Public so the app tests can draw it alone.
 */
@Composable
fun AttachmentsSection(
  attachments: FormAttachments,
  blobs: Map<String, BlobInfo>,
  cb: FormCallbacks,
) {
  val existing = attachments.existing?.takeIf { it > 0 }
  if (!attachments.canAdd && attachments.ids.isEmpty() && attachments.existingItems.isEmpty()) return
  if (!attachments.canAdd) {
    // The form's photo question takes new photos; these are the record's own, kept apart from it.
    Text(stringResource(R.string.form_attachments_other), style = questionLabelStyle())
  } else if (existing != null) {
    Text(
      stringResource(R.string.form_attachments_existing, existing),
      style = MaterialTheme.typography.bodyMedium,
      modifier = Modifier.testTag("form.attachments.existing"),
    )
  }
  val onDelete = attachments.onDeleteExisting
  var askDelete by remember { mutableStateOf<ExistingAttachment?>(null) }
  if (onDelete != null) {
    attachments.existingItems.forEach { item ->
      Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
        Text(item.name, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f).testTag("form.attachments.existing.name.${item.id}"))
        TextButton(onClick = { askDelete = item }, modifier = Modifier.testTag("form.attachments.existing.delete.${item.id}")) {
          Text(stringResource(R.string.form_attachment_delete), color = MaterialTheme.colorScheme.error)
        }
      }
    }
  }
  askDelete?.let { item ->
    AlertDialog(
      onDismissRequest = { askDelete = null },
      title = { Text(stringResource(R.string.form_attachment_delete_title)) },
      text = { Text(stringResource(R.string.form_attachment_delete_body, item.name)) },
      confirmButton = {
        TextButton(
          onClick = {
            askDelete = null
            onDelete?.invoke(item.id)
          },
          modifier = Modifier.testTag("form.attachments.existing.delete.confirm"),
        ) { Text(stringResource(R.string.form_attachment_delete), color = MaterialTheme.colorScheme.error) }
      },
      dismissButton = { TextButton(onClick = { askDelete = null }) { Text(stringResource(R.string.form_discard_keep)) } },
    )
  }
  // Nothing to add and nothing held: the photos on the portal were listed above, and the form's own photo question takes new ones.
  if (!attachments.canAdd && attachments.ids.isEmpty()) return
  BlobQuestion(
    path = ATTACHMENTS_PATH,
    label = if (attachments.canAdd) stringResource(R.string.form_photos_section) else "",
    blobIds = attachments.ids,
    blobs = blobs,
    enabled = attachments.canAdd,
    canRemove = true,
    showAdd = attachments.canAdd,
    tagKind = "photo",
    // With photos already on the record, "No photos yet" would be untrue.
    emptyText = stringResource(if (existing != null) R.string.form_attachments_none_new else R.string.form_no_photos),
    countText = stringResource(R.string.form_photo_count, attachments.ids.size),
    addText = stringResource(R.string.form_add_photo),
    onAdd = { cb.onTakePhoto(ATTACHMENTS_PATH) },
    onRemove = { blob -> cb.onRemovePhoto(ATTACHMENTS_PATH, blob) },
    showImages = true,
    secondaryText = stringResource(R.string.form_add_photo_gallery),
    onSecondary = { cb.onPickPhoto(ATTACHMENTS_PATH) },
  )
}

/** The files a record already holds for a question: each by name, with a Remove that asks first. */
@Composable
internal fun StoredFiles(path: String, names: List<String>, enabled: Boolean, onRemove: (Int) -> Unit) {
  var asking by remember(path) { mutableStateOf<Int?>(null) }
  asking?.let { index ->
    ConfirmDiscardDialog(
      title = stringResource(R.string.form_stored_remove_title),
      message = stringResource(R.string.form_stored_remove_message),
      confirmText = stringResource(R.string.form_stored_remove),
      confirmTag = "form.stored.remove.confirm.$path",
      keepTag = "form.stored.remove.keep.$path",
      onConfirm = { asking = null; onRemove(index) },
      onKeep = { asking = null },
    )
  }
  Column(modifier = Modifier.testTag("form.stored.$path")) {
    names.forEachIndexed { index, name ->
      Row(
        modifier = Modifier.fillMaxWidth().testTag("form.stored.$path.$index"),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
      ) {
        Text(name, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
        if (enabled) TextButton(
          onClick = { asking = index },
          modifier = Modifier.heightIn(min = 48.dp).testTag("form.stored.remove.$path.$index"),
        ) { Text(stringResource(R.string.form_stored_remove)) }
      }
    }
  }
}

/** A clip's first frame and length, read once from its file (the form's tile for a video). */
@Composable
internal fun VideoStill(path: String) {
  val facts by androidx.compose.runtime.produceState<Pair<android.graphics.Bitmap?, Long?>?>(null, path) {
    value = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
      val r = android.media.MediaMetadataRetriever()
      try {
        r.setDataSource(path)
        val ms = r.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
        r.getScaledFrameAtTime(0, android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 160, 160) to ms
      } catch (t: Throwable) {
        null to null
      } finally {
        try { r.release() } catch (t: Throwable) {}
      }
    }
  }
  val (frame, ms) = facts ?: (null to null)
  frame?.let {
    androidx.compose.foundation.Image(
      it.asImageBitmap(), contentDescription = null,
      modifier = Modifier.heightIn(max = 48.dp).padding(end = 8.dp).testTag("form.video.still"),
    )
  }
  ms?.let { Text(stringResource(R.string.form_video_length, ((it + 500) / 1000).toInt().coerceAtLeast(1)), modifier = Modifier.padding(end = 8.dp).testTag("form.video.length")) }
}

/**
 * A path or an area: what has been drawn ("12 points, 124 m"), and a button that opens the map to draw or change it. An
 * answer this phone cannot give back whole (a shape with a hole, or a path where an area is asked) is only shown, as it is.
 */
@Composable
internal fun ShapeQuestion(
  q: org.gratisgis.field.feature.forms.model.FormQuestion,
  path: String,
  label: String,
  value: kotlinx.serialization.json.JsonElement?,
  enabled: Boolean,
  summary: String?,
  draftKept: Boolean,
  onDraw: (() -> Unit)?,
  onChange: (kotlinx.serialization.json.JsonElement?) -> Unit,
) {
  val area = q.type == "geoshape"
  val buffer = q.type == "area-buffer"
  val route = q.type == "route"
  val has = value != null && value !is kotlinx.serialization.json.JsonNull
  Column(modifier = Modifier.testTag("form.input.$path"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    Text(
      when {
        has && summary != null -> summary
        has -> stringResource(R.string.form_shape_unreadable)
        else -> stringResource(if (route) R.string.form_route_none else if (buffer) R.string.form_buffer_none else if (area) R.string.form_area_none else R.string.form_path_none)
      },
      style = MaterialTheme.typography.bodyMedium,
      modifier = Modifier.testTag("form.shape.summary.$path"),
    )
    if (onDraw != null && enabled) {
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(onClick = onDraw, modifier = Modifier.heightIn(min = 48.dp).testTag("form.shape.draw.$path")) {
          Text(
            stringResource(
              when {
                draftKept -> R.string.form_shape_continue
                has && route -> R.string.form_route_change
                route -> R.string.form_route_draw
                has && buffer -> R.string.form_buffer_change
                has && area -> R.string.form_area_change
                has -> R.string.form_path_change
                buffer -> R.string.form_buffer_draw
                area -> R.string.form_area_draw
                else -> R.string.form_path_draw
              },
            ),
          )
        }
        if (has) {
          TextButton(onClick = { onChange(null) }, modifier = Modifier.heightIn(min = 48.dp).testTag("form.shape.clear.$path")) {
            Text(stringResource(R.string.form_shape_clear))
          }
        }
      }
    }
  }
}

/**
 * A pick-a-feature question: the name of the feature chosen (looked up with this person's own access, so a feature they
 * cannot read, or one that was deleted, reads as not available), a button that opens the list, and Clear. Only the
 * reference is saved. Same layout on iOS.
 */
@Composable
internal fun PickQuestion(
  q: org.gratisgis.field.feature.forms.model.FormQuestion,
  path: String,
  label: String,
  value: kotlinx.serialization.json.JsonElement?,
  enabled: Boolean,
  describe: suspend (org.gratisgis.field.feature.forms.model.FormQuestion, kotlinx.serialization.json.JsonElement?) -> String?,
  onChoose: (() -> Unit)?,
  onChange: (kotlinx.serialization.json.JsonElement?) -> Unit,
) {
  val has = value != null && value !is kotlinx.serialization.json.JsonNull
  // The name arrives after the lookup: null while it is being read is shown as "..." and never as "not available".
  val name by androidx.compose.runtime.produceState<PickName>(PickName.Loading, value) {
    this.value = if (!has) PickName.None else describe(q, value)?.let { PickName.Named(it) } ?: PickName.Gone
  }
  Column(modifier = Modifier.testTag("form.input.$path"), verticalArrangement = Arrangement.spacedBy(6.dp)) {
    Text(label, style = MaterialTheme.typography.labelLarge)
    Text(
      when (val n = name) {
        PickName.None -> stringResource(R.string.form_pick_none)
        PickName.Loading -> "\u2026"
        PickName.Gone -> stringResource(R.string.form_pick_gone)
        is PickName.Named -> n.text
      },
      style = MaterialTheme.typography.bodyMedium,
      modifier = Modifier.testTag("form.pick.summary.$path"),
    )
    if (onChoose != null && enabled) {
      Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedButton(onClick = onChoose, modifier = Modifier.heightIn(min = 48.dp).testTag("form.pick.choose.$path")) {
          Text(stringResource(if (has) R.string.form_pick_change else R.string.form_pick_choose))
        }
        if (has) {
          TextButton(onClick = { onChange(null) }, modifier = Modifier.heightIn(min = 48.dp).testTag("form.pick.clear.$path")) {
            Text(stringResource(R.string.form_shape_clear))
          }
        }
      }
    }
  }
}

private sealed interface PickName {
  data object None : PickName
  data object Loading : PickName
  data object Gone : PickName
  data class Named(val text: String) : PickName
}
