// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier

/**
 * Every shared component on one scrolling page, used by the screenshot test
 * to check light and dark themes at several font scales. Not shown in the
 * app. Strings are plain English because this never ships to a user.
 */
@Composable
fun ComponentGallery(modifier: Modifier = Modifier) {
  Column(
    modifier = modifier
      .fillMaxSize()
      .background(MaterialTheme.colorScheme.surface)
      .verticalScroll(rememberScrollState())
      .padding(bottom = Spacing.s16),
    verticalArrangement = Arrangement.spacedBy(Spacing.s12),
  ) {
    FieldHeader(title = "Component gallery", onBack = {}, backDescription = "Back", actions = {
      StatusChip("Sync 3", FieldTone.Info, FieldIcons.cloudUpload, onClick = {}, description = "Sync 3 changes")
    })
    Column(Modifier.padding(horizontal = Spacing.gutter), verticalArrangement = Arrangement.spacedBy(Spacing.s12)) {
      Text("Status chips", style = MaterialTheme.typography.titleMedium)
      Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        StatusChip("Offline", FieldTone.Warn, FieldIcons.wifiOff)
        StatusChip("2 drafts", FieldTone.Neutral, FieldIcons.pencil)
        StatusChip("1 refused", FieldTone.Danger, FieldIcons.alertTriangle)
      }
      Text("GPS bands", style = MaterialTheme.typography.titleMedium)
      Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        GpsPill(GpsBand.Excellent, "GPS 2 m, excellent")
        GpsPill(GpsBand.Poor, "GPS 80 m, poor", onClick = {})
      }
      Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        GpsPill(GpsBand.Good, "GPS 9 m, good")
        GpsPill(GpsBand.Fair, "GPS 30 m, fair")
        GpsPill(GpsBand.Unknown, "No GPS")
      }
      Text("Map controls", style = MaterialTheme.typography.titleMedium)
      Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s12)) {
        MapControl(FieldIcons.layers, "Layers", onClick = {})
        MapControl(FieldIcons.locateFixed, "Locate", onClick = {}, active = true)
        AddFab(FieldIcons.plus, "Add", onClick = {})
      }
      Text("Buttons", style = MaterialTheme.typography.titleMedium)
      PrimaryButton("Submit", onClick = {}, modifier = Modifier.fillMaxWidth(), icon = FieldIcons.send)
      SecondaryButton("Save draft", onClick = {}, modifier = Modifier.fillMaxWidth())
      DangerButton("Discard", onClick = {}, modifier = Modifier.fillMaxWidth())
      Text("Banners", style = MaterialTheme.typography.titleMedium)
      Banner("You are offline. Changes are saved on this phone.", FieldTone.Warn, FieldIcons.cloudOff)
      Banner("The server refused 1 change.", FieldTone.Danger, FieldIcons.alertTriangle)
      Banner("All changes are synced.", FieldTone.Success, FieldIcons.checkCircle)
    }
    Text("List rows", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(horizontal = Spacing.gutter))
    ListRow(
      title = "Hydrants",
      meta = "Updated 2 hours ago",
      onClick = {},
      chips = { StatusChip("Offline ready", FieldTone.Success, FieldIcons.check) },
      trailing = { RowChevron() },
    )
    ListRow(title = "A feature layer with a very long name that has to wrap onto a second line", meta = "128 features", onClick = {}, trailing = { RowChevron() })
    Box(Modifier.fillMaxWidth())
  }
}

/**
 * A placeholder map with a [FieldSheet] on it, holding a header, a location
 * bar and a full-width Submit like the collect form. The "map" counts taps so a
 * test can prove touches outside the sheet reach what is behind it.
 */
@Composable
fun SheetGallery(modifier: Modifier = Modifier) {
  var snap by remember { mutableStateOf(SheetSnap.Half) }
  var mapTaps by remember { mutableIntStateOf(0) }
  val c = Contour.colors
  Box(modifier.fillMaxSize().background(c.surface2)) {
    Box(
      Modifier
        .fillMaxSize()
        .clickable { mapTaps++ },
    ) {
      Text("map taps: $mapTaps", modifier = Modifier.padding(Spacing.s16), style = MaterialTheme.typography.bodyMedium)
    }
    FieldSheet(
      snap = snap,
      onSnapChange = { snap = it },
      handleDescription = "Sheet handle",
      stateDescription = if (snap == SheetSnap.Half) "Half height" else "Full height",
    ) {
      Text("Hydrant", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(horizontal = Spacing.gutter))
      Box(Modifier.fillMaxWidth().background(c.surface0).padding(Spacing.s12)) {
        Text("LOCATION  GPS 3 m, good", style = MaterialTheme.typography.labelMedium)
      }
      Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(Spacing.gutter)) {
        repeat(12) { Text("Field ${it + 1}", Modifier.padding(vertical = Spacing.s12)) }
      }
      PrimaryButton("Submit", onClick = {}, modifier = Modifier.fillMaxWidth().padding(Spacing.gutter))
    }
  }
}
