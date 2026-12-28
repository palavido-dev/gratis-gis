// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.gratisgis.field.feature.sync.SendMode
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.CollectionBytes
import org.gratisgis.field.core.database.OwnedBytes
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.ContourMono
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.design.ThemeMode
import java.time.Instant

/**
 * Work waiting to send that this account queued stays on its collection;
 * another account's on the same device moves to a collection id nobody
 * owns, so it counts under "Other" and not in this account's "waiting to send".
 */
internal fun AccountScope?.ownWork(rows: List<OwnedBytes>): List<CollectionBytes> =
  rows.map { r ->
    if (this != null && ownsWork(r.ownerUserId, r.portal)) CollectionBytes(r.collectionId, r.bytes)
    else CollectionBytes("other:" + r.collectionId, r.bytes)
  }

/** The numbers behind the storage card, read from Room. */
object StorageReader {
  suspend fun read(environment: OfflineEnvironment): StorageReport = withContext(Dispatchers.IO) {
    val db = environment.db
    val account = environment.accountScope()
    val owned = if (account == null) emptyList() else db.collections().all().filter { account.ownsCollection(it) }
    StorageModel.build(
      owned = owned,
      packages = db.storage().packageBytes(),
      packageFiles = db.offlinePackages().all().map { PackageFile(it.collectionId, it.filePath, it.sizeBytes) },
      features = db.storage().featureBytes(),
      schema = db.storage().schemaBytes(),
      queued = account.ownWork(db.storage().queuedBytesByOwner()),
      blobs = account.ownWork(db.storage().blobBytesByOwner()),
    )
  }

  /** How many of this account's queued rows are not yet sent, plus sent records whose photos still wait, for the sign-out hint. */
  fun unsentFlow(environment: OfflineEnvironment) =
    kotlinx.coroutines.flow.combine(environment.db.queue().observeAll(), environment.db.blobs().observeEvery()) { all, blobs ->
      val scope = environment.accountScope()
      // A record already sent whose photos still wait counts as one item too.
      if (scope == null) 0 else all.count { scope.ownsQueueRow(it) && it.syncStatus != "synced" } +
        org.gratisgis.field.core.database.PhotosWaiting.items(scope, all, blobs)
    }
}

/**
 * Screen `1l`: who is signed in, how much the device holds for this app
 * and where it goes (offline maps, data and forms, edits waiting to
 * send), Share diagnostics, and Sign out.
 *
 * Signing out is asked of the caller ([onSignOut]), which owns the
 * confirmation; Room keeps this account's copies and queued edits for
 * its next sign-in either way.
 */
@Composable
fun AccountScreen(
  environment: OfflineEnvironment,
  onSignOut: () -> Unit,
  modifier: Modifier = Modifier,
  leftHanded: Boolean = false,
  onLeftHandedChange: ((Boolean) -> Unit)? = null,
  themeMode: ThemeMode = ThemeMode.System,
  onThemeModeChange: ((ThemeMode) -> Unit)? = null,
  keepScreenOn: Boolean = false,
  onKeepScreenOnChange: ((Boolean) -> Unit)? = null,
  snapToFeatures: Boolean = true,
  onSnapToFeaturesChange: ((Boolean) -> Unit)? = null,
  gpsRequiredM: Double? = null,
  onGpsRequiredMChange: ((Double?) -> Unit)? = null,
  saveToGallery: Boolean = false,
  onSaveToGalleryChange: ((Boolean) -> Unit)? = null,
  /** Other portals this phone has signed in to; tapping one asks the caller to switch to it. */
  savedPortals: List<SavedPortal> = emptyList(),
  onSwitchPortal: ((SavedPortal) -> Unit)? = null,
  onForgetPortal: ((SavedPortal) -> Unit)? = null,
  sendMinutes: Int = SendMode.IMMEDIATE,
  onSendMinutesChange: ((Int) -> Unit)? = null,
  /** What the portal and the organization allow for voice and track logs; anything below "on" is said in plain words. */
  fieldPolicy: org.gratisgis.field.core.network.FieldPolicy = org.gratisgis.field.core.network.FieldPolicy.DEFAULT,
  /** Shown just above Sign out: the About row, which the app module supplies (it owns the About screen). */
  aboutRow: @Composable () -> Unit = {},
  /** The utility networks saved on this phone (the app module owns them); empty hides the section. */
  savedNetworks: suspend () -> List<SavedNetwork> = { emptyList() },
  /** Deletes one saved network by hand. */
  onRemoveNetwork: (suspend (String) -> Unit)? = null,
) {
  val scope = rememberCoroutineScope()
  val name = environment.signedInName()
  val host = environment.portalHost()
  var report by remember { mutableStateOf<StorageReport?>(null) }
  var diagnostics by remember { mutableStateOf<DiagnosticsState>(DiagnosticsState.Idle) }
  val unsent by remember(environment) { StorageReader.unsentFlow(environment) }.collectAsState(initial = 0)
  // The queue changing (a row sent, a photo taken) changes the "waiting to send" slice.
  LaunchedEffect(unsent) { report = StorageReader.read(environment) }

  Column(
    modifier = modifier
      .fillMaxSize()
      .testTag("screen.account")
      .verticalScroll(rememberScrollState())
      .padding(horizontal = Spacing.s16, vertical = Spacing.s8),
    verticalArrangement = Arrangement.spacedBy(Spacing.s12),
  ) {
    Text(stringResource(R.string.account_title), style = MaterialTheme.typography.headlineSmall)

    Card(Modifier.fillMaxWidth()) {
      Row(Modifier.padding(Spacing.s12), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s12)) {
        Box(
          Modifier.size(46.dp).clip(CircleShape).background(MaterialTheme.colorScheme.primaryContainer),
          contentAlignment = Alignment.Center,
        ) {
          Text((name?.firstOrNull() ?: '?').uppercase(), style = MaterialTheme.typography.titleMedium)
        }
        Column(Modifier.weight(1f)) {
          Text(name ?: stringResource(R.string.account_signed_out), style = MaterialTheme.typography.titleSmall, modifier = Modifier.testTag("account.name"))
          if (host != null) Text(host, style = ContourMono, modifier = Modifier.testTag("account.portal"))
        }
        if (name != null) {
          Text(
            stringResource(R.string.account_session_ok),
            style = MaterialTheme.typography.labelMedium,
            color = Contour.colors.success,
          )
        }
      }
    }

    if (fieldPolicy != org.gratisgis.field.core.network.FieldPolicy.DEFAULT) {
      Card(Modifier.fillMaxWidth().testTag("account.policy")) {
        Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
          Text(stringResource(R.string.account_policy_title), style = MaterialTheme.typography.titleSmall)
          if (!fieldPolicy.voiceAllowed) Text(stringResource(R.string.account_policy_voice_off), style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("account.policy.voice"))
          else if (fieldPolicy.voiceOnDeviceOnly) Text(stringResource(R.string.account_policy_voice_on_device), style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("account.policy.voice"))
          if (!fieldPolicy.trackLogs) Text(stringResource(R.string.account_policy_tracks_off), style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("account.policy.tracks"))
        }
      }
    }

    if (onSwitchPortal != null && savedPortals.isNotEmpty()) {
      Card(Modifier.fillMaxWidth().testTag("account.portals")) {
        Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
          Text(stringResource(R.string.account_portals_title), style = MaterialTheme.typography.titleSmall)
          Text(stringResource(R.string.account_portals_hint), style = MaterialTheme.typography.bodySmall)
          SavedPortalCards(savedPortals, onSwitchPortal, onForgetPortal)
        }
      }
    }

    if (onLeftHandedChange != null || onThemeModeChange != null || onKeepScreenOnChange != null || onSnapToFeaturesChange != null || onGpsRequiredMChange != null || onSendMinutesChange != null) {
      Card(Modifier.fillMaxWidth().testTag("account.preferences")) {
        Column(Modifier.padding(vertical = Spacing.s8)) {
          Text(
            stringResource(R.string.account_prefs_title),
            style = MaterialTheme.typography.titleSmall,
            modifier = Modifier.padding(horizontal = Spacing.s12, vertical = Spacing.s8),
          )
          if (onThemeModeChange != null) {
            Column(Modifier.padding(horizontal = Spacing.s12, vertical = Spacing.s8).selectableGroup().testTag("account.theme")) {
              Text(stringResource(R.string.account_theme), style = MaterialTheme.typography.bodyLarge)
              Row(Modifier.fillMaxWidth().padding(top = Spacing.s8), horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
                ThemeMode.entries.forEach { mode ->
                  val label = when (mode) {
                    ThemeMode.System -> stringResource(R.string.account_theme_system)
                    ThemeMode.Light -> stringResource(R.string.account_theme_light)
                    ThemeMode.Dark -> stringResource(R.string.account_theme_dark)
                  }
                  val chosen = mode == themeMode
                  Box(
                    Modifier
                      .weight(1f)
                      .heightIn(min = 56.dp)
                      .clip(MaterialTheme.shapes.medium)
                      .background(if (chosen) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceVariant)
                      .selectable(selected = chosen, role = Role.RadioButton, onClick = { onThemeModeChange(mode) })
                      .testTag("account.theme.${mode.name}"),
                    contentAlignment = Alignment.Center,
                  ) {
                    Text(label, style = MaterialTheme.typography.titleSmall)
                  }
                }
              }
            }
          }
          if (onLeftHandedChange != null) {
            PreferenceSwitch(
              stringResource(R.string.account_left_handed),
              stringResource(R.string.account_left_handed_hint),
              leftHanded,
              onLeftHandedChange,
              "account.left_handed",
            )
          }
          if (onSnapToFeaturesChange != null) {
            PreferenceSwitch(
              stringResource(R.string.account_snap),
              stringResource(R.string.account_snap_hint),
              snapToFeatures,
              onSnapToFeaturesChange,
              "account.snap",
            )
          }
          if (onGpsRequiredMChange != null) {
            GpsRequiredField(gpsRequiredM, onGpsRequiredMChange)
          }
          if (onSendMinutesChange != null) {
            SendModeField(sendMinutes, onSendMinutesChange)
          }
          if (onSaveToGalleryChange != null) {
            PreferenceSwitch(
              stringResource(R.string.account_save_gallery),
              // The second sentence is about Android only (the album, the version it needs); iOS shows the first.
              stringResource(R.string.account_save_gallery_hint) + " " + stringResource(R.string.account_save_gallery_hint_android),
              saveToGallery,
              onSaveToGalleryChange,
              "account.save_gallery",
            )
          }
          if (onKeepScreenOnChange != null) {
            PreferenceSwitch(
              stringResource(R.string.account_keep_awake),
              stringResource(R.string.account_keep_awake_hint),
              keepScreenOn,
              onKeepScreenOnChange,
              "account.keep_awake",
            )
          }
        }
      }
    }

    val jobsRunning = environment.jobs.jobs.collectAsState().value.values.any { it.running }
    StorageCard(report, removeEnabled = !jobsRunning, onRemoveShared = { m ->
      scope.launch {
        environment.accountScope()?.let { OfflineAreaStore.removeFile(environment.db, it, m.path) }
        report = StorageReader.read(environment)
      }
    })

    SavedNetworksCard(savedNetworks, onRemoveNetwork, removeEnabled = !jobsRunning, accountKey = name to host)

    Card(Modifier.fillMaxWidth()) {
      Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        Text(stringResource(R.string.account_diagnostics_title), style = MaterialTheme.typography.titleSmall)
        Text(
          stringResource(R.string.account_diagnostics_hint),
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        OutlinedButton(
          onClick = {
            scope.launch {
              diagnostics = DiagnosticsState.Working
              diagnostics = try {
                val text = buildDiagnostics(environment, report ?: StorageReader.read(environment))
                val file = withContext(Dispatchers.IO) { Diagnostics.write(environment.diagnosticsDir, text, Instant.now()) }
                environment.shareDiagnostics(file)
                DiagnosticsState.Done
              } catch (t: kotlinx.coroutines.CancellationException) {
                throw t
              } catch (t: Throwable) {
                DiagnosticsState.Failed(t.message ?: t.toString())
              }
            }
          },
          enabled = diagnostics != DiagnosticsState.Working,
          modifier = Modifier.fillMaxWidth().testTag("account.diagnostics"),
        ) { Text(stringResource(R.string.account_diagnostics)) }
        when (val d = diagnostics) {
          DiagnosticsState.Done -> Text(
            stringResource(R.string.account_diagnostics_made),
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.testTag("account.diagnostics.done"),
          )
          is DiagnosticsState.Failed -> Text(
            stringResource(R.string.account_diagnostics_failed, d.message),
            color = MaterialTheme.colorScheme.error,
            style = MaterialTheme.typography.bodySmall,
          )
          else -> Unit
        }
      }
    }

    if (unsent > 0) {
      Text(
        pluralStringResource(R.plurals.account_unsent_hint, unsent, unsent),
        style = MaterialTheme.typography.bodySmall,
        color = Contour.colors.warn,
        modifier = Modifier.testTag("account.unsent"),
      )
    }
    aboutRow()
    OutlinedButton(
      onClick = onSignOut,
      enabled = name != null,
      modifier = Modifier.fillMaxWidth().testTag("account.sign_out"),
    ) { Text(stringResource(R.string.account_sign_out), color = MaterialTheme.colorScheme.error) }
  }
}

@Composable
private fun PreferenceSwitch(title: String, hint: String, value: Boolean, onChange: (Boolean) -> Unit, tag: String) {
  Row(
    Modifier
      .fillMaxWidth()
      .heightIn(min = 56.dp)
      .toggleable(value = value, role = Role.Switch, onValueChange = onChange)
      .padding(horizontal = Spacing.s12, vertical = Spacing.s8)
      .testTag(tag),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(Spacing.s12),
  ) {
    Column(Modifier.weight(1f)) {
      Text(title, style = MaterialTheme.typography.bodyLarge)
      Text(hint, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    // An off switch keeps a visible outline in the dark theme, where the default one nearly vanishes.
    Switch(
      checked = value,
      onCheckedChange = null,
      colors = SwitchDefaults.colors(uncheckedBorderColor = MaterialTheme.colorScheme.onSurfaceVariant),
    )
  }
}

private sealed interface DiagnosticsState {
  data object Idle : DiagnosticsState
  data object Working : DiagnosticsState
  data object Done : DiagnosticsState
  data class Failed(val message: String) : DiagnosticsState
}

private suspend fun buildDiagnostics(environment: OfflineEnvironment, shown: StorageReport): String {
  // The leftover-files count looks at every file, so it runs only here, when the diagnostics are made, not on each refresh.
  val leftover = withContext(Dispatchers.IO) {
    environment.photoFolder?.let { photos -> environment.packageFolder?.let { packages -> LeftoverFiles.scan(environment.db, photos, packages) } }
  }
  val storage = shown.copy(leftover = leftover)
  val info = environment.diagnosticsInfo()
  val log = environment.recentLog(300)
  val account = environment.accountScope()
  return withContext(Dispatchers.IO) {
    val db = environment.db
    val collections = if (account == null) emptyList() else db.collections().all().filter { account.ownsCollection(it) }
    val queue = if (account == null) emptyList() else collections.flatMap { db.queue().forCollection(it.id) }.filter { account.ownsQueueRow(it) }
    val blobs = if (account == null) emptyList() else db.blobs().forAccount(account.userId, account.portal)
    Diagnostics.report(info, Instant.now(), storage, collections.size, queue, blobs, log)
  }
}

@Composable
private fun StorageCard(report: StorageReport?, removeEnabled: Boolean = true, onRemoveShared: (SharedMap) -> Unit = {}) {
  var toRemove by remember { mutableStateOf<SharedMap?>(null) }
  val maps = Contour.colors.accent
  val data = Contour.colors.contour
  val unsent = Contour.colors.warn
  val other = MaterialTheme.colorScheme.outline
  toRemove?.let { m ->
    AlertDialog(
      onDismissRequest = { toRemove = null },
      title = { Text(stringResource(R.string.account_shared_remove_title)) },
      text = {
        Text(
          if (m.heldElsewhere) {
            stringResource(R.string.account_shared_remove_body_kept, m.collectionTitles.joinToString(", "))
          } else {
            stringResource(R.string.account_shared_remove_body, m.collectionTitles.joinToString(", "), StorageModel.formatBytes(m.bytes))
          },
        )
      },
      confirmButton = {
        TextButton(onClick = { toRemove = null; onRemoveShared(m) }, modifier = Modifier.testTag("account.shared.remove.confirm")) {
          Text(stringResource(R.string.account_shared_remove))
        }
      },
      dismissButton = { TextButton(onClick = { toRemove = null }) { Text(stringResource(R.string.offline_cancel)) } },
    )
  }
  Card(Modifier.fillMaxWidth().testTag("account.storage")) {
    Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Text(stringResource(R.string.account_storage_title), style = MaterialTheme.typography.titleSmall)
      if (report == null) {
        Text(stringResource(R.string.account_storage_loading), style = MaterialTheme.typography.bodySmall)
        return@Column
      }
      Text(
        stringResource(R.string.account_storage_total, StorageModel.formatBytes(report.totalBytes)),
        style = ContourMono,
        modifier = Modifier.testTag("account.storage.total"),
      )
      if (report.totalBytes > 0) {
        val shares = report.barShares
        val colors = listOf(maps, data, unsent, other)
        Row(Modifier.fillMaxWidth().height(10.dp).clip(RoundedCornerShape(5.dp)).testTag("account.storage.bar")) {
          shares.forEachIndexed { i, share ->
            if (share > 0f) Box(Modifier.weight(share).height(10.dp).background(colors[i]))
          }
        }
        Legend(maps, stringResource(R.string.account_legend_maps), StorageModel.formatBytes(report.mapsBytes), "account.legend.maps")
        Legend(data, stringResource(R.string.account_legend_data), StorageModel.formatBytes(report.dataBytes + report.schemaBytes), "account.legend.data")
        Legend(unsent, stringResource(R.string.account_legend_unsent), StorageModel.formatBytes(report.unsentBytes), "account.legend.unsent")
        if (report.sharedMapsBytes > 0) {
          Text(
            stringResource(R.string.account_maps_shared, StorageModel.formatBytes(report.sharedMapsBytes)),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.testTag("account.maps.shared"),
          )
        }
        if (report.otherBytes > 0) {
          Legend(other, stringResource(R.string.account_legend_other), StorageModel.formatBytes(report.otherBytes), "account.legend.other")
        }
      } else {
        Text(stringResource(R.string.account_storage_empty), style = MaterialTheme.typography.bodySmall)
      }
      Text(
        stringResource(R.string.account_storage_note),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
      if (report.collections.any { it.totalBytes > 0 }) {
        Text(stringResource(R.string.account_collections_title), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = Spacing.s8))
        report.collections.filter { it.totalBytes > 0 }.forEach { c ->
          Column(Modifier.fillMaxWidth().testTag("account.storage.collection.${c.collectionId}")) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
              Text(c.title, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
              Text(StorageModel.formatBytes(c.totalBytes), style = ContourMono)
            }
            Text(
              stringResource(
                R.string.account_collection_parts,
                StorageModel.formatBytes(c.mapsBytes),
                StorageModel.formatBytes(c.dataBytes + c.schemaBytes),
                StorageModel.formatBytes(c.unsentBytes),
              ),
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (c.sharedMapsBytes > 0) {
              Text(
                stringResource(R.string.account_collection_shared, StorageModel.formatBytes(c.sharedMapsBytes)),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
              )
            }
          }
        }
        if (report.sharedOverlapBytes > 0) {
          Text(
            stringResource(R.string.account_collections_overlap),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
          )
        }
        if (report.sharedMaps.isNotEmpty()) {
          Text(stringResource(R.string.account_shared_title), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = Spacing.s8))
          report.sharedMaps.forEach { m ->
            Row(Modifier.fillMaxWidth().testTag("account.shared.${m.path.hashCode()}"), verticalAlignment = Alignment.CenterVertically) {
              Column(Modifier.weight(1f)) {
                Text(StorageModel.formatBytes(m.bytes), style = MaterialTheme.typography.bodyMedium)
                Text(
                  stringResource(R.string.account_shared_used_by, m.collectionTitles.joinToString(", ")),
                  style = MaterialTheme.typography.bodySmall,
                  color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
              }
              TextButton(onClick = { toRemove = m }, enabled = removeEnabled, modifier = Modifier.testTag("account.shared.remove.${m.path.hashCode()}")) {
                Text(stringResource(R.string.account_shared_remove))
              }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun Legend(color: Color, label: String, size: String, tag: String) {
  Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}.testTag(tag), verticalAlignment = Alignment.CenterVertically) {
    Box(Modifier.size(10.dp).clip(CircleShape).background(color))
    Text(label, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(start = Spacing.s8).weight(1f))
    Text(size, style = ContourMono)
  }
}

/** The device's own, stricter GPS accuracy in metres: empty for none. The collection's requirement can only be tightened by it. */
@Composable
private fun GpsRequiredField(valueM: Double?, onChange: (Double?) -> Unit) {
  var text by remember { mutableStateOf(valueM?.let { formatRequired(it) }.orEmpty()) }
  val parsed = text.trim().replace(',', '.').toDoubleOrNull()
  val invalid = text.isNotBlank() && (parsed == null || parsed < GPS_MIN_M || parsed > GPS_MAX_M)
  Column(Modifier.padding(horizontal = Spacing.s12, vertical = Spacing.s8), verticalArrangement = Arrangement.spacedBy(Spacing.s4)) {
    Text(stringResource(R.string.account_gps_required), style = MaterialTheme.typography.bodyLarge)
    Text(
      stringResource(R.string.account_gps_required_hint),
      style = MaterialTheme.typography.bodySmall,
      color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
    OutlinedTextField(
      value = text,
      onValueChange = { v ->
        text = v
        val n = v.trim().replace(',', '.').toDoubleOrNull()
        when {
          v.isBlank() -> onChange(null)
          n != null && n >= GPS_MIN_M && n <= GPS_MAX_M -> onChange(n)
        }
      },
      singleLine = true,
      isError = invalid,
      suffix = { Text("m") },
      supportingText = if (invalid) {
        { Text(stringResource(R.string.account_gps_required_invalid, formatRequired(GPS_MIN_M), formatRequired(GPS_MAX_M))) }
      } else {
        null
      },
      keyboardOptions = androidx.compose.foundation.text.KeyboardOptions(keyboardType = androidx.compose.ui.text.input.KeyboardType.Decimal),
      modifier = Modifier.fillMaxWidth().testTag("account.gps_required"),
    )
  }
}

private const val GPS_MIN_M = 0.1
private const val GPS_MAX_M = 1000.0

private fun formatRequired(m: Double): String = if (m == m.toLong().toDouble()) m.toLong().toString() else m.toString()

@Composable
private fun SendModeField(value: Int, onChange: (Int) -> Unit) {
  Column(Modifier.padding(horizontal = Spacing.s12, vertical = Spacing.s8).selectableGroup().testTag("account.send_mode"), verticalArrangement = Arrangement.spacedBy(Spacing.s4)) {
    Text(stringResource(R.string.account_send_mode), style = MaterialTheme.typography.bodyLarge)
    Text(
      stringResource(R.string.account_send_mode_hint),
      style = MaterialTheme.typography.bodySmall,
      color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
    SendMode.choices.forEach { choice ->
      val label = when (choice) {
        SendMode.IMMEDIATE -> stringResource(R.string.account_send_now)
        SendMode.MANUAL -> stringResource(R.string.account_send_manual)
        else -> stringResource(R.string.account_send_every, choice)
      }
      Row(
        Modifier
          .fillMaxWidth()
          .heightIn(min = 48.dp)
          .selectable(selected = choice == value, role = Role.RadioButton, onClick = { onChange(choice) })
          .testTag("account.send_mode.$choice"),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        androidx.compose.material3.RadioButton(selected = choice == value, onClick = null)
        Text(label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(start = Spacing.s12))
      }
    }
  }
}

/** A utility network saved on the phone: its id, its name, and the space it takes. */
data class SavedNetwork(val id: String, val title: String, val bytes: Long)

/**
 * The utility networks saved on this phone, each with its size and a Remove. A network no collection links to any
 * more is never tidied up on its own, so this is where the person takes one off. Hidden when there are none.
 */
@Composable
private fun SavedNetworksCard(list: suspend () -> List<SavedNetwork>, onRemove: (suspend (String) -> Unit)?, removeEnabled: Boolean, accountKey: Any?) {
  val scope = rememberCoroutineScope()
  var networks by remember(accountKey) { mutableStateOf<List<SavedNetwork>>(emptyList()) }
  // Read off the main thread, and again if the screen outlives a switch of account.
  LaunchedEffect(accountKey) { networks = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { list() } }
  var toRemove by remember { mutableStateOf<SavedNetwork?>(null) }
  toRemove?.let { n ->
    AlertDialog(
      onDismissRequest = { toRemove = null },
      title = { Text(stringResource(R.string.account_network_remove_title)) },
      text = { Text(stringResource(R.string.account_network_remove_body, n.title, StorageModel.formatBytes(n.bytes))) },
      confirmButton = {
        TextButton(
          onClick = {
            toRemove = null
            scope.launch {
              onRemove?.invoke(n.id)
              networks = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { list() }
            }
          },
          modifier = Modifier.testTag("account.network.remove.confirm"),
        ) { Text(stringResource(R.string.account_shared_remove)) }
      },
      dismissButton = { TextButton(onClick = { toRemove = null }) { Text(stringResource(R.string.offline_cancel)) } },
    )
  }
  if (networks.isEmpty() || onRemove == null) return
  Card(Modifier.fillMaxWidth().testTag("account.networks")) {
    Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Text(stringResource(R.string.account_networks_title), style = MaterialTheme.typography.titleSmall)
      Text(
        stringResource(R.string.account_networks_hint),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
      networks.forEach { n ->
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
          Column(Modifier.weight(1f)) {
            Text(n.title, style = MaterialTheme.typography.bodyMedium)
            Text(StorageModel.formatBytes(n.bytes), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
          }
          TextButton(onClick = { toRemove = n }, enabled = removeEnabled, modifier = Modifier.testTag("account.network.remove")) {
            Text(stringResource(R.string.account_shared_remove))
          }
        }
      }
    }
  }
}
