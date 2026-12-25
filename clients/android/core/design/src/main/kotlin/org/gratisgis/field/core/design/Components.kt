// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/*
 * The shared kit (plan/android-ui-redesign-plan.md, section 6.5). Screens
 * compose these instead of Material parts directly, so size, shape and
 * colour are decided once: 48dp targets, 56dp for the actions used on
 * every record, 13sp the smallest text, status carried by an icon and a
 * word as well as a colour.
 */

/** What a chip or banner is saying. Colour is never the only signal: callers pair a tone with an icon and a word. */
enum class FieldTone { Neutral, Success, Warn, Danger, Info }

/** Text, fill and outline for a [FieldTone] on the current theme. The fill is opaque. */
@Immutable
data class ToneColors(val text: Color, val fill: Color, val border: Color)

@Composable
fun FieldTone.colors(): ToneColors {
  val c = Contour.colors
  val surface = MaterialTheme.colorScheme.surface
  val base = when (this) {
    FieldTone.Neutral -> return ToneColors(c.ink, c.surface2, c.border)
    FieldTone.Success -> c.success
    FieldTone.Warn -> c.warn
    FieldTone.Danger -> c.danger
    FieldTone.Info -> c.info
  }
  return ToneColors(base, tintOver(base, surface, c.tintAlpha), base.copy(alpha = 0.4f))
}

/**
 * The bar at the top of a screen: back arrow, a one-line title, then
 * [actions] (chips, the overflow button). It draws under the status bar
 * and pads for it, so it never collides with the clock.
 */
@Composable
fun FieldHeader(
  title: String,
  modifier: Modifier = Modifier,
  onBack: (() -> Unit)? = null,
  backDescription: String = "",
  backTestTag: String? = null,
  titleSlot: (@Composable () -> Unit)? = null,
  actions: @Composable RowScope.() -> Unit = {},
) {
  Surface(modifier = modifier.fillMaxWidth(), color = MaterialTheme.colorScheme.surface) {
    Column {
      Row(
        modifier = Modifier
          .windowInsetsPadding(WindowInsets.statusBars)
          .heightIn(min = 56.dp)
          .padding(horizontal = Spacing.s4),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
      ) {
        if (onBack != null) {
          IconButton(
            onClick = onBack,
            modifier = Modifier.size(Spacing.touchTarget).then(if (backTestTag != null) Modifier.testTag(backTestTag) else Modifier),
          ) {
            FieldIcon(FieldIcons.arrowLeft, backDescription, tint = MaterialTheme.colorScheme.primary)
          }
        } else {
          Spacer(Modifier.width(Spacing.s12))
        }
        if (titleSlot != null) {
          Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) { titleSlot() }
        } else {
          Text(
            text = title,
            style = MaterialTheme.typography.titleMedium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
          )
        }
        actions()
        Spacer(Modifier.width(Spacing.s4))
      }
      HorizontalDivider(color = MaterialTheme.colorScheme.outline)
    }
  }
}

/**
 * A small status pill: icon, a word or number, a tone. 36dp tall; with an
 * [onClick] its tap area grows to 48dp. Used for "Sync 3", "Offline",
 * "2 drafts", "1 refused" and the GPS reading. An empty [label] shows the
 * icon alone; give a [description] then so a screen reader still says it.
 */
@Composable
fun StatusChip(
  label: String,
  tone: FieldTone,
  @DrawableRes icon: Int,
  modifier: Modifier = Modifier,
  onClick: (() -> Unit)? = null,
  description: String? = null,
  /**
   * Give every chip the 48dp tap height a tappable one has, so a row mixing tappable and plain
   * chips lines up on one centre line instead of the plain ones sitting higher.
   */
  evenHeight: Boolean = false,
) {
  val t = tone.colors()
  val tapArea = (if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick).minimumInteractiveComponentSize() else Modifier)
    .then(if (evenHeight) Modifier.heightIn(min = 48.dp) else Modifier)
  Box(
    modifier = modifier.then(tapArea).semantics(mergeDescendants = true) {
      if (description != null) contentDescription = description
    },
    contentAlignment = Alignment.Center,
  ) {
    Row(
      modifier = Modifier
        .height(36.dp)
        .clip(CircleShape)
        .background(t.fill)
        .border(1.dp, t.border, CircleShape)
        .padding(horizontal = Spacing.s12),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      FieldIcon(icon, null, tint = t.text, size = 18.dp)
      if (label.isNotEmpty()) {
        Text(
          text = label,
          style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold),
          color = t.text,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      }
    }
  }
}

/**
 * How good the position is, banded as the PWA's `gpsAccuracyBand`: up to
 * 5 m excellent, 15 m good, 50 m fair, beyond that poor.
 */
enum class GpsBand { Excellent, Good, Fair, Poor, Unknown }

fun gpsBand(accuracyM: Double?): GpsBand = when {
  accuracyM == null -> GpsBand.Unknown
  accuracyM <= 5.0 -> GpsBand.Excellent
  accuracyM <= 15.0 -> GpsBand.Good
  accuracyM <= 50.0 -> GpsBand.Fair
  else -> GpsBand.Poor
}

/** The tone a [GpsBand] is drawn in. */
fun GpsBand.tone(): FieldTone = when (this) {
  GpsBand.Excellent, GpsBand.Good -> FieldTone.Success
  GpsBand.Fair -> FieldTone.Warn
  GpsBand.Poor -> FieldTone.Danger
  GpsBand.Unknown -> FieldTone.Neutral
}

/**
 * The GPS reading, for example "GPS 2.4 m, good". The caller builds [label]
 * from translated strings and puts the band word in it, so the state is
 * words and an icon as well as a colour. Tapping it opens the location sheet.
 */
@Composable
fun GpsPill(
  band: GpsBand,
  label: String,
  modifier: Modifier = Modifier,
  onClick: (() -> Unit)? = null,
) {
  StatusChip(label = label, tone = band.tone(), icon = FieldIcons.locateFixed, modifier = modifier, onClick = onClick)
}

/**
 * A control floating on the map: zoom, compass, search, Layers, Locate.
 * 48dp, opaque (never translucent over the map), with a border and a
 * small shadow. [active] fills it with the accent, for Locate while following.
 */
@Composable
fun MapControl(
  @DrawableRes icon: Int,
  description: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  active: Boolean = false,
  round: Boolean = true,
) {
  val c = Contour.colors
  Surface(
    onClick = onClick,
    modifier = modifier.size(Spacing.mapControl).semantics { contentDescription = description },
    shape = if (round) CircleShape else MaterialTheme.shapes.small,
    color = if (active) c.accent else c.surface1,
    contentColor = if (active) c.accentInk else c.accent,
    border = BorderStroke(1.dp, c.border),
    shadowElevation = 2.dp,
  ) {
    Box(contentAlignment = Alignment.Center) {
      FieldIcon(icon, null)
    }
  }
}

/**
 * The Add button on the map: a 56dp circle in the accent with a white ring
 * and a heavy plus, as in the PWA (bright teal with a black plus in dark
 * mode, deep teal with a white plus in light mode).
 */
@Composable
fun AddFab(
  @DrawableRes icon: Int,
  description: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  enabled: Boolean = true,
) {
  val c = Contour.colors
  Surface(
    onClick = onClick,
    enabled = enabled,
    modifier = modifier.size(Spacing.fab).semantics { contentDescription = description },
    shape = CircleShape,
    color = c.accent,
    contentColor = c.accentInk,
    border = BorderStroke(3.dp, Color.White),
    shadowElevation = 6.dp,
  ) {
    Box(contentAlignment = Alignment.Center) {
      FieldIcon(icon, null, size = 32.dp)
    }
  }
}

@Composable
private fun ButtonContent(text: String, @DrawableRes icon: Int?, loading: Boolean) {
  Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
    if (loading) {
      CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.dp, color = LocalContentColor.current)
    } else if (icon != null) {
      FieldIcon(icon, null, size = 20.dp)
    }
    Text(text)
  }
}

private val ButtonPadding = PaddingValues(horizontal = 20.dp, vertical = 12.dp)

/** The one filled action on a screen: Submit, Next, Add Point. 56dp tall. */
@Composable
fun PrimaryButton(
  text: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  @DrawableRes icon: Int? = null,
  enabled: Boolean = true,
  loading: Boolean = false,
) {
  Button(
    onClick = onClick,
    enabled = enabled && !loading,
    modifier = modifier.heightIn(min = Spacing.commitButton),
    shape = MaterialTheme.shapes.small,
    contentPadding = ButtonPadding,
  ) {
    ButtonContent(text, icon, loading)
  }
}

/** An outlined action next to a primary one: Back, Save draft, Update. 56dp tall. */
@Composable
fun SecondaryButton(
  text: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  @DrawableRes icon: Int? = null,
  enabled: Boolean = true,
  /** The text and icon colour when enabled; unset keeps the theme's. */
  contentColor: androidx.compose.ui.graphics.Color = androidx.compose.ui.graphics.Color.Unspecified,
) {
  OutlinedButton(
    onClick = onClick,
    enabled = enabled,
    modifier = modifier.heightIn(min = Spacing.commitButton),
    shape = MaterialTheme.shapes.small,
    border = BorderStroke(1.5.dp, if (enabled) MaterialTheme.colorScheme.outline else MaterialTheme.colorScheme.outlineVariant),
    contentPadding = ButtonPadding,
    colors = if (contentColor == androidx.compose.ui.graphics.Color.Unspecified) {
      androidx.compose.material3.ButtonDefaults.outlinedButtonColors()
    } else {
      androidx.compose.material3.ButtonDefaults.outlinedButtonColors(contentColor = contentColor)
    },
  ) {
    ButtonContent(text, icon, loading = false)
  }
}

/** An outlined action that throws something away: Discard, Sign out, Remove. Always confirmed by the caller. */
@Composable
fun DangerButton(
  text: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  @DrawableRes icon: Int? = null,
  enabled: Boolean = true,
) {
  val error = MaterialTheme.colorScheme.error
  OutlinedButton(
    onClick = onClick,
    enabled = enabled,
    modifier = modifier.heightIn(min = Spacing.commitButton),
    shape = MaterialTheme.shapes.small,
    border = BorderStroke(1.5.dp, error),
    contentPadding = ButtonPadding,
    colors = androidx.compose.material3.ButtonDefaults.outlinedButtonColors(contentColor = error),
  ) {
    ButtonContent(text, icon, loading = false)
  }
}

/** A message bar: an icon, a sentence, and an optional action. Offline notices, warnings, errors. */
@Composable
fun Banner(
  text: String,
  tone: FieldTone,
  @DrawableRes icon: Int,
  modifier: Modifier = Modifier,
  action: (@Composable () -> Unit)? = null,
) {
  val t = tone.colors()
  Row(
    modifier = modifier
      .fillMaxWidth()
      .clip(MaterialTheme.shapes.medium)
      .background(t.fill)
      .border(1.dp, t.border, MaterialTheme.shapes.medium)
      .padding(horizontal = Spacing.s12, vertical = Spacing.s12),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(Spacing.s12),
  ) {
    FieldIcon(icon, null, tint = t.text)
    Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurface, modifier = Modifier.weight(1f))
    action?.invoke()
  }
}

/**
 * A row in a list, as in the PWA catalog: an optional leading tile, a
 * title (two lines at most), a meta line, an optional row of chips, and
 * an optional trailing slot (a chevron, a button). At least 72dp tall.
 */
@Composable
fun ListRow(
  title: String,
  modifier: Modifier = Modifier,
  meta: String? = null,
  onClick: (() -> Unit)? = null,
  leading: (@Composable () -> Unit)? = null,
  chips: (@Composable () -> Unit)? = null,
  trailing: (@Composable () -> Unit)? = null,
) {
  val tap = if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier
  Row(
    modifier = modifier
      .fillMaxWidth()
      .then(tap)
      .heightIn(min = 72.dp)
      .padding(horizontal = Spacing.gutter, vertical = Spacing.s12),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(Spacing.s16),
  ) {
    leading?.invoke()
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Spacing.s4)) {
      Text(title, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
      if (meta != null) {
        Text(meta, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
      }
      chips?.invoke()
    }
    trailing?.invoke()
  }
}

/**
 * A confirmation. [destructive] draws the confirm word in the error
 * colour. Say what is lost in [message], including photos and another
 * account's parked work.
 */
@Composable
fun ConfirmDialog(
  title: String,
  message: String,
  confirmLabel: String,
  dismissLabel: String,
  onConfirm: () -> Unit,
  onDismiss: () -> Unit,
  destructive: Boolean = false,
) {
  AlertDialog(
    onDismissRequest = onDismiss,
    shape = MaterialTheme.shapes.medium,
    containerColor = MaterialTheme.colorScheme.surface,
    title = { Text(title) },
    text = { Text(message) },
    confirmButton = {
      TextButton(
        onClick = onConfirm,
        modifier = Modifier.heightIn(min = Spacing.touchTarget),
        colors = androidx.compose.material3.ButtonDefaults.textButtonColors(
          contentColor = if (destructive) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
        ),
      ) { Text(confirmLabel) }
    },
    dismissButton = {
      TextButton(onClick = onDismiss, modifier = Modifier.heightIn(min = Spacing.touchTarget)) { Text(dismissLabel) }
    },
  )
}

/** Space reserved for a trailing slot so rows line up: used with [ListRow] chevrons. */
@Composable
fun RowChevron(modifier: Modifier = Modifier, tint: Color = MaterialTheme.colorScheme.onSurfaceVariant) {
  FieldIcon(FieldIcons.chevronRight, null, modifier = modifier, tint = tint)
}
