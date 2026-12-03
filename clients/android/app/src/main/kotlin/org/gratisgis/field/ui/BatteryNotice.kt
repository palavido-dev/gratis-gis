// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.core.content.ContextCompat
import org.gratisgis.field.R
import org.gratisgis.field.core.design.R as Design
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import org.gratisgis.field.core.design.FieldTone
import org.gratisgis.field.core.design.colors
import org.gratisgis.field.core.design.FieldIcon
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.Spacing

/** The phone's charge: a percentage and whether it is on a charger. */
data class BatteryReading(val percent: Int, val charging: Boolean) {

  /** How loudly to say it: nothing above 20%, a warning at 20%, an alarm at 10%, nothing while charging. */
  val level: BatteryLevel
    get() = when {
      charging -> BatteryLevel.Fine
      percent <= CRITICAL_PERCENT -> BatteryLevel.Critical
      percent <= LOW_PERCENT -> BatteryLevel.Low
      else -> BatteryLevel.Fine
    }

  companion object {
    const val LOW_PERCENT = 20
    const val CRITICAL_PERCENT = 10

    /** From Android's sticky `ACTION_BATTERY_CHANGED` intent. Null when it carries no level. */
    fun of(intent: Intent?): BatteryReading? {
      intent ?: return null
      val level = intent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
      val scale = intent.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
      if (level < 0 || scale <= 0) return null
      // On a charger or a cable is what matters; the status word lags a moment behind the plug.
      val plugged = intent.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0)
      return BatteryReading(level * 100 / scale, charging = plugged != 0)
    }
  }
}

enum class BatteryLevel { Fine, Low, Critical }

/** The battery, kept up to date while the caller is on screen. */
@Composable
fun rememberBattery(): State<BatteryReading?> {
  val context = LocalContext.current
  val state = remember { mutableStateOf<BatteryReading?>(null) }
  DisposableEffect(context) {
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(c: Context, intent: Intent) {
        state.value = BatteryReading.of(intent)
      }
    }
    // The sticky broadcast answers at once with the current level.
    val sticky = ContextCompat.registerReceiver(context, receiver, IntentFilter(Intent.ACTION_BATTERY_CHANGED), ContextCompat.RECEIVER_NOT_EXPORTED)
    state.value = BatteryReading.of(sticky)
    onDispose { runCatching { context.unregisterReceiver(receiver) } }
  }
  return state
}

/**
 * "Battery 18%. Send what you have." at 20% and 10% on the map, with a Sync
 * action (which opens the Outbox) when something is waiting. A dead phone
 * in the field loses nothing that is saved, but it strands what was never sent.
 */
@Composable
fun BatteryNotice(reading: BatteryReading, waiting: Int, onOutbox: () -> Unit, modifier: Modifier = Modifier) {
  val t = (if (reading.level == BatteryLevel.Critical) FieldTone.Danger else FieldTone.Warn).colors()
  Surface(
    // A screen reader says so when it appears, without being asked to look.
    modifier = modifier.testTag("map.battery").semantics { liveRegion = LiveRegionMode.Polite },
    shape = MaterialTheme.shapes.medium,
    color = t.fill,
    contentColor = t.text,
    border = BorderStroke(1.dp, t.border),
  ) {
    Row(
      Modifier.padding(start = Spacing.s12, top = Spacing.s4, bottom = Spacing.s4, end = Spacing.s4),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
    ) {
      FieldIcon(FieldIcons.battery, null, size = 18.dp)
      Text(
        stringResource(if (waiting > 0) R.string.battery_notice_send else R.string.battery_notice, reading.percent),
        style = MaterialTheme.typography.labelMedium,
        modifier = Modifier.weight(1f, fill = false),
      )
      if (waiting > 0) {
        // It opens the Outbox, where Sync now is; the label says so rather than promise a send.
        TextButton(onClick = onOutbox, modifier = Modifier.testTag("map.battery.outbox")) {
          Text(stringResource(Design.string.screen_outbox), color = t.text)
        }
      }
    }
  }
}
