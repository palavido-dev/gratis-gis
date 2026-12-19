// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import android.graphics.Bitmap
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.launch
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.FieldIcon
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.Spacing

/** One bitmap, read off the main thread. Null while loading and when the picture is not available. */
@Composable
private fun rememberPhotoBitmap(photo: FeaturePhoto, maxEdge: Int): Pair<Boolean, Bitmap?> {
  val app = LocalContext.current.applicationContext as FieldApplication
  val state = produceState<Pair<Boolean, Bitmap?>>(initialValue = false to null, photo.id, maxEdge) {
    value = true to PhotoBitmaps.load(app, photo, maxEdge)
  }
  return state.value
}

/** The feature's pictures as a row of thumbnails; a tap opens [onOpen] at that picture. */
@Composable
fun PhotoStrip(photos: List<FeaturePhoto>, onOpen: (Int) -> Unit, modifier: Modifier = Modifier) {
  LazyRow(
    modifier = modifier.testTag("feature.photos"),
    horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
  ) {
    itemsIndexed(photos, key = { _, p -> p.id }) { index, photo ->
      val (done, bitmap) = rememberPhotoBitmap(photo, PhotoBitmaps.THUMB_EDGE)
      val description = stringResource(R.string.details_photo_cd, index + 1, photos.size)
      Box(
        Modifier
          .size(88.dp)
          .clip(RoundedCornerShape(10.dp))
          .background(Contour.colors.muted.copy(alpha = 0.15f))
          .clickable { onOpen(index) }
          .semantics { contentDescription = description }
          .testTag("feature.photo.$index"),
        contentAlignment = Alignment.Center,
      ) {
        if (bitmap != null) {
          Image(bitmap.asImageBitmap(), contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize().testTag("feature.photo.$index.loaded"))
        } else if (done) {
          Text("!", style = MaterialTheme.typography.titleMedium, color = Contour.colors.muted)
        }
      }
    }
  }
}

/** Which picture a step from [page] lands on, or null at either end. */
internal object PhotoPaging {
  fun target(page: Int, count: Int, delta: Int): Int? {
    val next = page + delta
    return if (count > 1 && next in 0 until count) next else null
  }
}

/** The larger view: swipe between the pictures, double-tap to zoom, Close to leave. */
@Composable
fun PhotoViewer(photos: List<FeaturePhoto>, startIndex: Int, onClose: () -> Unit, canDelete: Boolean = false, onDelete: (FeaturePhoto) -> Unit = {}) {
  Dialog(
    onDismissRequest = onClose,
    properties = DialogProperties(usePlatformDefaultWidth = false, dismissOnClickOutside = false),
  ) {
    val pager = rememberPagerState(initialPage = startIndex.coerceIn(0, photos.lastIndex)) { photos.size }
    var zoomed by remember { mutableStateOf(false) }
    var confirmDelete by remember { mutableStateOf(false) }
    val current = photos.getOrNull(pager.currentPage)
    val scope = rememberCoroutineScope()
    Box(Modifier.fillMaxSize().background(Color.Black).testTag("feature.photo.viewer")) {
      HorizontalPager(state = pager, userScrollEnabled = !zoomed, modifier = Modifier.fillMaxSize()) { page ->
        ZoomablePhoto(photos[page], active = pager.currentPage == page, onZoomChange = { zoomed = it })
      }
      // Arrows beside the swipe, so moving on is easy to find; they step aside while a picture is zoomed in.
      if (photos.size > 1 && !zoomed) {
        for ((delta, tag, label, side) in listOf(
          StepButton(-1, "feature.photo.previous", R.string.details_photo_previous, Alignment.CenterStart),
          StepButton(1, "feature.photo.next", R.string.details_photo_next, Alignment.CenterEnd),
        )) {
          val target = PhotoPaging.target(pager.currentPage, photos.size, delta)
          if (target != null) {
            val description = stringResource(label)
            Box(
              Modifier.align(side).padding(Spacing.s8).size(48.dp).clip(CircleShape).background(Color.Black.copy(alpha = 0.35f))
                .clickable { scope.launch { pager.animateScrollToPage(target) } }
                .testTag(tag)
                .semantics { contentDescription = description },
              contentAlignment = Alignment.Center,
            ) {
              FieldIcon(
                FieldIcons.chevronRight, null, tint = Color.White,
                modifier = if (delta < 0) Modifier.graphicsLayer(rotationZ = 180f) else Modifier,
              )
            }
          }
        }
      }
      Column(Modifier.statusBarsPadding().align(Alignment.TopCenter).padding(Spacing.s8)) {
        Box(Modifier.fillMaxWidth().height(56.dp)) {
          Text(
            "${pager.currentPage + 1} / ${photos.size}",
            color = Color.White,
            style = MaterialTheme.typography.titleMedium,
            textAlign = TextAlign.Center,
            modifier = Modifier.align(Alignment.Center),
          )
          if (canDelete && current?.deletable == true) {
            TextButton(onClick = { confirmDelete = true }, modifier = Modifier.align(Alignment.CenterStart).heightIn(min = 48.dp).testTag("feature.photo.delete")) {
              Text(stringResource(R.string.details_photo_delete), color = Color(0xFFFF8A80))
            }
          }
          TextButton(onClick = onClose, modifier = Modifier.align(Alignment.CenterEnd).heightIn(min = 48.dp).testTag("feature.photo.close")) {
            Text(stringResource(R.string.details_close), color = Color.White)
          }
        }
      }
    }
    if (confirmDelete && current != null) {
      AlertDialog(
        onDismissRequest = { confirmDelete = false },
        title = { Text(stringResource(R.string.details_photo_delete_title)) },
        text = { Text(stringResource(R.string.details_photo_delete_body)) },
        confirmButton = {
          TextButton(
            onClick = {
              confirmDelete = false
              onDelete(current)
              onClose()
            },
            modifier = Modifier.testTag("feature.photo.delete.confirm"),
          ) { Text(stringResource(R.string.details_photo_delete), color = MaterialTheme.colorScheme.error) }
        },
        dismissButton = {
          TextButton(onClick = { confirmDelete = false }, modifier = Modifier.testTag("feature.photo.delete.cancel")) { Text(stringResource(R.string.dialog_cancel)) }
        },
      )
    }
  }
}

private data class StepButton(val delta: Int, val tag: String, val label: Int, val side: Alignment)

@Composable
private fun ZoomablePhoto(photo: FeaturePhoto, active: Boolean, onZoomChange: (Boolean) -> Unit) {
  val (done, bitmap) = rememberPhotoBitmap(photo, PhotoBitmaps.LARGE_EDGE)
  var scale by remember { mutableFloatStateOf(1f) }
  var offsetX by remember { mutableFloatStateOf(0f) }
  var offsetY by remember { mutableFloatStateOf(0f) }
  Box(
    Modifier
      .fillMaxSize()
      .pointerInput(photo.id) {
        detectTapGestures(onDoubleTap = {
          val zoomIn = scale == 1f
          scale = if (zoomIn) 2.5f else 1f
          offsetX = 0f
          offsetY = 0f
          if (active) onZoomChange(zoomIn)
        })
      }
      .pointerInput(photo.id, scale > 1f) {
        // Dragging pans only while zoomed in. At 1x no detector is installed: even one that does nothing takes the
        // touch from the pager, so the swipe between pictures stopped.
        if (scale <= 1f) return@pointerInput
        detectDragGestures { change, drag ->
          if (scale > 1f) {
            change.consume()
            val limitX = size.width * (scale - 1f) / 2f
            val limitY = size.height * (scale - 1f) / 2f
            offsetX = (offsetX + drag.x).coerceIn(-limitX, limitX)
            offsetY = (offsetY + drag.y).coerceIn(-limitY, limitY)
          }
        }
      },
    contentAlignment = Alignment.Center,
  ) {
    if (bitmap != null) {
      Image(
        bitmap.asImageBitmap(),
        contentDescription = photo.name,
        contentScale = ContentScale.Fit,
        modifier = Modifier
          .fillMaxSize()
          .graphicsLayer(scaleX = scale, scaleY = scale, translationX = offsetX, translationY = offsetY),
      )
    } else if (done) {
      Text(stringResource(R.string.details_photo_unavailable), color = Color.White, textAlign = TextAlign.Center, modifier = Modifier.padding(Spacing.s16))
    }
  }
}
