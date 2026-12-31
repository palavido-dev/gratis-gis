// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import android.Manifest
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.runtime.collectAsState
import kotlinx.coroutines.launch
import org.gratisgis.field.core.database.TrackDao
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.location.LocationPermissions
import org.gratisgis.field.core.location.LocationSource
import org.gratisgis.field.core.location.ReceiverInfo
import java.util.Locale

/** What the screen needs from the app. */
interface InstrumentsEnvironment {
  /** The merged position: the receiver's when it is flowing, the phone's otherwise. */
  val location: LocationSource
  val receiver: ExternalGnssSource
  val tracks: TrackDao

  /** Who is signed in, for listing only their tracks. Null when nobody is. */
  fun trackOwner(): TrackOwner?
}

/** The person and portal a track is recorded for and listed under. */
data class TrackOwner(val userId: String, val portal: String)

/**
 * Design screen 1k, reached by tapping the GPS banner: which receiver
 * feeds the position and how good it is, the track log switch, the
 * receivers to choose from, and recent tracks to share as GPX.
 */
@Composable
fun LocationInstrumentsScreen(env: InstrumentsEnvironment, modifier: Modifier = Modifier) {
  val context = LocalContext.current
  val scope = rememberCoroutineScope()
  val loc by env.location.state.collectAsState()
  val link by env.receiver.link.collectAsState()
  val recording by TrackLogHost.recording.collectAsState()
  val owner = remember { env.trackOwner() }
  val tracks by remember(owner) {
    owner?.let { env.tracks.observeFor(it.userId, it.portal) } ?: kotlinx.coroutines.flow.flowOf(emptyList())
  }.collectAsState(initial = emptyList())
  val colors = Contour.colors

  // The map underneath has stopped watching; this screen watches while it is open.
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  DisposableEffect(env.location, lifecycle) {
    var hold: AutoCloseable? = null
    val observer = LifecycleEventObserver { _, event ->
      when (event) {
        Lifecycle.Event.ON_START -> if (hold == null) hold = env.location.hold()
        Lifecycle.Event.ON_STOP -> {
          hold?.close()
          hold = null
        }
        else -> Unit
      }
    }
    lifecycle.addObserver(observer)
    onDispose {
      lifecycle.removeObserver(observer)
      hold?.close()
    }
  }

  var refresh by remember { mutableIntStateOf(0) }
  var message by remember { mutableStateOf<String?>(null) }
  val usbDenied = stringResource(R.string.loc_usb_denied)

  // Starting the track log needs the position permission (unless a receiver is feeding it); the
  // notification permission is asked alongside and the track records either way.
  val notificationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
    TrackLogHost.start(context)
  }
  fun startTrack() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED
    ) {
      notificationLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
    } else {
      TrackLogHost.start(context)
    }
  }
  val locationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
    env.location.refreshPermission()
    if (granted[Manifest.permission.ACCESS_FINE_LOCATION] == true) startTrack()
  }
  val bluetoothLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { refresh++ }

  Column(
    modifier.verticalScroll(rememberScrollState()).padding(Spacing.s16).testTag("instruments.screen"),
    verticalArrangement = Arrangement.spacedBy(Spacing.s12),
  ) {
    Text(stringResource(R.string.loc_title), style = MaterialTheme.typography.titleLarge)

    // The receiver card: whose fix is in use and how good it is.
    val info = loc.receiver
    Card(tint = colors.success.takeIf { info != null }, tag = "instruments.receiver") {
      if (info != null) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          Column(Modifier.weight(1f)) {
            Text(info.name, style = MaterialTheme.typography.titleMedium, modifier = Modifier.testTag("instruments.receiver_name"))
            Text(
              receiverSummary(info, loc.fix?.accuracyM, loc.satellitesUsed),
              color = colors.muted,
              style = MaterialTheme.typography.bodyMedium,
              modifier = Modifier.testTag("instruments.receiver_summary"),
            )
          }
          Text(stringResource(R.string.loc_in_use), color = colors.success, style = MaterialTheme.typography.labelLarge)
        }
        Row(Modifier.fillMaxWidth().padding(top = Spacing.s8), horizontalArrangement = Arrangement.SpaceBetween) {
          Metric(stringResource(R.string.loc_hdop), info.hdop?.let { fmt(it) } ?: "–")
          Metric(stringResource(R.string.loc_pdop), info.pdop?.let { fmt(it) } ?: "–")
          Metric(stringResource(R.string.loc_corrections), info.correctionAgeS?.let { stringResource(R.string.loc_corrections_age, fmt(it)) } ?: "–")
        }
      } else {
        Text(stringResource(R.string.loc_phone_gps), style = MaterialTheme.typography.titleMedium)
        val acc = loc.fix?.accuracyM
        Text(
          if (acc != null) stringResource(R.string.loc_accuracy, fmt(acc)) else stringResource(R.string.loc_waiting),
          color = colors.muted,
          style = MaterialTheme.typography.bodyMedium,
        )
      }
      linkLine(link)?.let { Text(it, color = colors.muted, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(top = Spacing.s8).testTag("instruments.link")) }
      if (info == null && link != LinkStatus.Idle) {
        Text(stringResource(R.string.loc_phone_fallback), color = colors.muted, style = MaterialTheme.typography.bodySmall)
      }
    }

    // The track log. When the organization has turned it off, the card says so and offers no switch.
    val trackAllowed by TrackLogHost.allowed.collectAsState()
    if (!trackAllowed) {
      Card(tag = "instruments.track_off") {
        Column {
          Text(stringResource(R.string.loc_track_title), style = MaterialTheme.typography.titleMedium)
          Text(stringResource(R.string.loc_track_off_by_org), color = colors.muted, style = MaterialTheme.typography.bodyMedium)
        }
      }
    } else Card(tag = "instruments.track") {
      Row(verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
          Text(stringResource(R.string.loc_track_title), style = MaterialTheme.typography.titleMedium)
          Text(
            stringResource(if (owner == null) R.string.loc_track_need_signin else R.string.loc_track_subtitle),
            color = colors.muted,
            style = MaterialTheme.typography.bodyMedium,
          )
        }
        Switch(
          checked = recording != null,
          enabled = owner != null || recording != null,
          onCheckedChange = { on ->
            if (!on) {
              TrackLogHost.stop(context)
            } else if (!TrackLogHost.canStart(context)) {
              locationLauncher.launch(LocationPermissions.REQUEST)
            } else {
              startTrack()
            }
          },
          colors = org.gratisgis.field.core.design.fieldSwitchColors(),
          modifier = Modifier.testTag("instruments.track_switch"),
        )
      }
      recording?.let {
        Text(
          stringResource(R.string.loc_track_recording, it.pointCount, formatDistance(it.distanceM)),
          modifier = Modifier.padding(top = Spacing.s8).testTag("instruments.track_progress"),
          style = MaterialTheme.typography.bodyMedium,
        )
      }
    }

    // Receivers to choose from.
    Card(tag = "instruments.receivers") {
      Text(stringResource(R.string.loc_receivers_title), style = MaterialTheme.typography.titleMedium)
      Text(stringResource(R.string.loc_receivers_help), color = colors.muted, style = MaterialTheme.typography.bodySmall)
      val choice = env.receiver.choice
      val btAllowed = BluetoothSppTransport.hasPermission(context)
      val options = remember(refresh, btAllowed) {
        BluetoothSppTransport.pairedReceivers(context) + UsbSerialTransport.attachedReceivers(context)
      }
      if (!btAllowed) {
        TextButton(onClick = { BluetoothSppTransport.permissionNeeded()?.let(bluetoothLauncher::launch) }, modifier = Modifier.testTag("instruments.bluetooth_allow")) {
          Text(stringResource(R.string.loc_bluetooth_allow))
        }
      }
      if (options.isEmpty()) {
        Text(stringResource(R.string.loc_none_found), modifier = Modifier.padding(vertical = Spacing.s8), style = MaterialTheme.typography.bodyMedium)
      }
      for (o in options) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
          Column(Modifier.weight(1f)) {
            Text(o.name, style = MaterialTheme.typography.bodyLarge)
            Text(connectionLabel(o.kind), color = colors.muted, style = MaterialTheme.typography.bodySmall)
          }
          if (choice?.kind == o.kind && choice.address == o.address) {
            // After a replug the system has forgotten the permission: a USB receiver can be allowed again from here.
            if (o.kind == LinkKind.USB) {
              TextButton(
                onClick = {
                  message = null
                  UsbSerialTransport.requestPermission(context, o) { ok -> if (ok) env.receiver.select(o) else message = usbDenied }
                },
                modifier = Modifier.testTag("instruments.usb_allow_again"),
              ) { Text(stringResource(R.string.loc_usb_allow_again)) }
            }
            Text(stringResource(R.string.loc_in_use), color = colors.success, style = MaterialTheme.typography.labelLarge)
          } else {
            OutlinedButton(
              onClick = {
                message = null
                if (o.kind == LinkKind.USB) {
                  UsbSerialTransport.requestPermission(context, o) { ok ->
                    if (ok) env.receiver.select(o) else message = usbDenied
                  }
                } else {
                  env.receiver.select(o)
                }
              },
              modifier = Modifier.testTag("instruments.use"),
            ) { Text(stringResource(R.string.loc_use)) }
          }
        }
      }
      message?.let { Text(it, color = colors.danger, style = MaterialTheme.typography.bodySmall) }
      Row {
        TextButton(onClick = { refresh++ }, modifier = Modifier.testTag("instruments.refresh")) { Text(stringResource(R.string.loc_refresh)) }
        if (choice != null) {
          TextButton(onClick = { env.receiver.select(null) }, modifier = Modifier.testTag("instruments.stop_using")) {
            Text(stringResource(R.string.loc_stop_using, choice.name))
          }
        }
      }
      Text(stringResource(R.string.loc_untested), color = colors.muted, style = MaterialTheme.typography.bodySmall)
    }

    // Recent tracks.
    Card(tag = "instruments.tracks") {
      Text(stringResource(R.string.loc_tracks_recent), style = MaterialTheme.typography.titleMedium)
      if (tracks.isEmpty()) Text(stringResource(R.string.loc_tracks_none), color = colors.muted, style = MaterialTheme.typography.bodyMedium)
      for (t in tracks.take(5)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
          Column(Modifier.weight(1f)) {
            Text(t.name, style = MaterialTheme.typography.bodyLarge)
            Text(stringResource(R.string.loc_track_summary, t.pointCount, formatDistance(t.distanceM)), color = colors.muted, style = MaterialTheme.typography.bodySmall)
          }
          if (t.endedAt != null) {
            TextButton(onClick = {
              scope.launch { Tracks.shareIntent(context, env.tracks, t.id)?.let { context.startActivity(android.content.Intent.createChooser(it, null)) } }
            }, modifier = Modifier.testTag("instruments.share")) { Text(stringResource(R.string.loc_track_share)) }
          }
        }
      }
    }
  }
}

@Composable
private fun Card(tint: androidx.compose.ui.graphics.Color? = null, tag: String, merge: Boolean = false, content: @Composable () -> Unit) {
  val colors = Contour.colors
  Surface(
    modifier = Modifier.fillMaxWidth().testTag(tag).then(if (merge) Modifier.semantics(mergeDescendants = true) {} else Modifier),
    shape = MaterialTheme.shapes.medium,
    color = MaterialTheme.colorScheme.surface,
    border = BorderStroke(1.dp, tint ?: colors.border),
  ) {
    Column(Modifier.padding(Spacing.s12)) { content() }
  }
}

@Composable
private fun Metric(label: String, value: String) {
  Column {
    Text(label, color = Contour.colors.muted, style = MaterialTheme.typography.labelSmall)
    Text(value, style = MaterialTheme.typography.bodyMedium)
  }
}

@Composable
private fun connectionLabel(kind: String): String =
  if (kind == LinkKind.USB) stringResource(R.string.loc_connection_usb) else stringResource(R.string.loc_connection_bluetooth)

/** "Bluetooth · RTK fixed · 14 satellites · ±0.02 m" (design 1k). */
@Composable
private fun receiverSummary(info: ReceiverInfo, accuracyM: Double?, satellites: Int?): String {
  val parts = buildList {
    add(connectionLabel(info.connection))
    FixTypes.labelRes(info.fixType)?.let { add(stringResource(it)) }
    satellites?.let { add(stringResource(R.string.loc_satellites, it)) }
    accuracyM?.let { add(stringResource(R.string.loc_accuracy, fmt(it))) }
  }
  return parts.joinToString(" · ")
}

@Composable
private fun linkLine(link: LinkStatus): String? = when (link) {
  LinkStatus.Idle -> null
  is LinkStatus.Connecting -> stringResource(R.string.loc_link_connecting, link.receiver.name)
  is LinkStatus.Connected -> if (link.hasFix) null else stringResource(R.string.loc_link_no_fix, link.receiver.name)
  is LinkStatus.Failed -> stringResource(
    R.string.loc_link_failed,
    link.receiver.name,
    if (link.message == ExternalGnssSource.STOPPED_MESSAGE) stringResource(R.string.link_stopped) else link.message,
    (link.retryInMs / 1000).toInt(),
  )
}

private fun fmt(v: Double): String =
  if (v < 10.0) String.format(Locale.getDefault(), "%.2f", v).trimEnd('0').trimEnd('.', ',') else String.format(Locale.getDefault(), "%.0f", v)
