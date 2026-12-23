// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/**
 * The icon set: Lucide, as in the portal and the PWA, so the app and the
 * web read as one product. Each is a 24dp vector with a 2dp round stroke,
 * generated from the lucide-static SVGs (ISC licence, see
 * THIRD_PARTY_NOTICES.md); the tint comes from the content colour.
 */
object FieldIcons {
  val arrowLeft = R.drawable.ic_lucide_arrow_left
  val search = R.drawable.ic_lucide_search
  val layers = R.drawable.ic_lucide_layers
  val list = R.drawable.ic_lucide_list
  /** Records in view: a table, since a bulleted list reads as a legend to GIS users. */
  val table = R.drawable.ic_lucide_table
  val locateFixed = R.drawable.ic_lucide_locate_fixed
  val crosshair = R.drawable.ic_lucide_crosshair
  val plus = R.drawable.ic_lucide_plus
  val minus = R.drawable.ic_lucide_minus
  // The needle points straight up, so a map turned by its bearing shows where north is.
  val compass = R.drawable.ic_lucide_navigation_2
  val moreVertical = R.drawable.ic_lucide_ellipsis_vertical
  val cloudOff = R.drawable.ic_lucide_cloud_off
  val cloudDownload = R.drawable.ic_lucide_cloud_download
  val cloudUpload = R.drawable.ic_lucide_cloud_upload
  val check = R.drawable.ic_lucide_check
  val checkCircle = R.drawable.ic_lucide_circle_check
  val alertTriangle = R.drawable.ic_lucide_triangle_alert
  val circleSlash = R.drawable.ic_lucide_circle_slash
  val camera = R.drawable.ic_lucide_camera
  val image = R.drawable.ic_lucide_image
  val close = R.drawable.ic_lucide_x
  val trash = R.drawable.ic_lucide_trash_2
  val pencil = R.drawable.ic_lucide_pencil
  val copy = R.drawable.ic_lucide_copy
  val undo = R.drawable.ic_lucide_undo_2
  val chevronRight = R.drawable.ic_lucide_chevron_right
  val chevronDown = R.drawable.ic_lucide_chevron_down
  val account = R.drawable.ic_lucide_circle_user_round
  val battery = R.drawable.ic_lucide_battery
  val bluetooth = R.drawable.ic_lucide_bluetooth
  val satellite = R.drawable.ic_lucide_satellite
  val map = R.drawable.ic_lucide_map
  val download = R.drawable.ic_lucide_download
  val refresh = R.drawable.ic_lucide_refresh_cw
  val send = R.drawable.ic_lucide_send
  val wifiOff = R.drawable.ic_lucide_wifi_off
  val scanBarcode = R.drawable.ic_lucide_scan_barcode
  val mic = R.drawable.ic_lucide_mic
  val penLine = R.drawable.ic_lucide_pen_line
  val listChecks = R.drawable.ic_lucide_list_checks
  val flash = R.drawable.ic_lucide_flashlight
  val flashOff = R.drawable.ic_lucide_flashlight_off
  val switchCamera = R.drawable.ic_lucide_switch_camera
  val clipboardList = R.drawable.ic_lucide_clipboard_list
  val loader = R.drawable.ic_lucide_loader
  val navigation = R.drawable.ic_lucide_navigation
  val move = R.drawable.ic_lucide_move
  val route = R.drawable.ic_lucide_route
}

/**
 * One of [FieldIcons]. [contentDescription] is null for an icon that
 * sits beside a word saying the same thing, so TalkBack does not read it twice.
 */
@Composable
fun FieldIcon(
  @DrawableRes id: Int,
  contentDescription: String?,
  modifier: Modifier = Modifier,
  tint: Color = LocalContentColor.current,
  size: Dp = 24.dp,
) {
  Icon(
    painter = painterResource(id),
    contentDescription = contentDescription,
    modifier = modifier.size(size),
    tint = tint,
  )
}
