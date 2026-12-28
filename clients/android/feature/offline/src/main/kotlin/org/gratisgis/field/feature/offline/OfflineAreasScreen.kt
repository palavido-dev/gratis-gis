// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import android.os.StatFs
import android.text.format.DateUtils
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import java.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.gratisgis.field.core.database.OfflinePackageEntity
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.network.ItemSummary
import org.gratisgis.field.core.network.OfflineAreaWithPackage
import org.gratisgis.field.core.network.withExtras

/** What the device holds of the collection's data, for the card at the top. */
private data class DataSummary(val downloadedAt: String?, val layers: Int, val features: Int)

/**
 * Screen `1c`: one collection's offline areas. The prepared areas the
 * portal lists, whether each is on this device and current, and what
 * can be done: download, update, delete. "Update data" re-reads the
 * collection's features, pulling only what changed since the last time
 * (the downloader's delta path).
 *
 * Downloads run in [OfflineEnvironment.jobs], so one carries on when the
 * person leaves the screen and is shown again when they come back.
 */
@Composable
fun OfflineAreasScreen(
  environment: OfflineEnvironment,
  collection: ItemSummary,
  modifier: Modifier = Modifier,
  /** Opens the map with "Download this area" up (the records and chosen basemaps in one action). */
  onDownloadArea: (() -> Unit)? = null,
) {
  val id = collection.id
  val imageryName = stringResource(R.string.offline_imagery)
  val scope = rememberCoroutineScope()
  val online by environment.online.collectAsState()
  val job = environment.jobs.jobs.collectAsState().value[id]
  val running = job?.running == true

  var server by remember(id) { mutableStateOf<List<OfflineAreaWithPackage>?>(null) }
  var asked by remember(id) { mutableStateOf(false) }
  var stored by remember(id) { mutableStateOf<List<OfflinePackageEntity>>(emptyList()) }
  var summary by remember(id) { mutableStateOf(DataSummary(null, 0, 0)) }
  var reload by remember(id) { mutableStateOf(0) }
  var toDelete by remember(id) { mutableStateOf<AreaRow?>(null) }
  var toRename by remember(id) { mutableStateOf<AreaRow?>(null) }
  var renameFailed by remember(id) { mutableStateOf(false) }

  // A download that ended without an error has been shown here, so leaving the page forgets it:
  // the next visit does not open on an old "finished" line. A failed one stays until dismissed.
  DisposableEffect(id) {
    onDispose {
      val last = environment.jobs.jobs.value[id]
      if (last != null && !last.running && last.error == null) environment.jobs.dismiss(id)
    }
  }

  // What is on the device now, and (online) what the portal lists. Again
  // when the network comes or goes, a download finishes, or a delete lands.
  LaunchedEffect(id, online, running, job?.serial, reload) {
    val account = environment.accountScope()
    withContext(Dispatchers.IO) {
      stored = environment.db.offlinePackages().forCollection(id)
      val row = environment.db.collections().get(id)?.takeIf { account != null && account.ownsCollection(it) }
      summary = DataSummary(
        downloadedAt = row?.downloadedAt,
        layers = if (row != null) environment.db.layers().forCollection(id).size else 0,
        features = if (row != null) environment.db.features().countOwnForCollection(id) else 0,
      )
    }
    val client = environment.portal()
    server = if (online && client != null) {
      runCatching { client.listOfflineAreas(id).areas.withExtras(imageryName) }.getOrNull()
    } else {
      null
    }
    asked = true
  }

  val rows = OfflineAreasModel.rows(server, stored)

  // While the portal is still preparing an area, ask again every 12 seconds so its percent moves.
  val anyPreparing = rows.any { it.state == AreaState.Preparing }
  LaunchedEffect(anyPreparing, reload) {
    if (anyPreparing) {
      kotlinx.coroutines.delay(12_000L)
      reload += 1
    }
  }

  // Which other collections of this account use the same map file as each row on the phone.
  var sharedWith by remember(id) { mutableStateOf<Map<String, List<String>>>(emptyMap()) }
  LaunchedEffect(id, stored, reload, job?.serial) {
    sharedWith = withContext(Dispatchers.IO) {
      stored.associate { it.areaId to OfflineAreaStore.sharedWith(environment.db, id, it.areaId) }.filterValues { it.isNotEmpty() }
    }
  }

  // Room on the device, read again whenever a download starts or stops.
  val context = LocalContext.current
  var freeBytes by remember(id) { mutableStateOf<Long?>(null) }
  LaunchedEffect(id, running, reload) {
    freeBytes = withContext(Dispatchers.IO) {
      runCatching { StatFs(context.filesDir.path).availableBytes }.getOrNull()
    }
  }

  val askNotifications = rememberNotificationAsk()

  fun startDataNow() {
    environment.jobs.start(id, OfflineJob.Kind.Collection) { onProgress ->
      val account = environment.accountScope() ?: error("Not signed in")
      val downloader = environment.downloader() ?: error("Not signed in")
      downloader.download(collection, account, onProgress)
    }.also { started -> if (started) DownloadKeepAliveHost.start(context) }
  }

  fun startAreaNow(row: AreaRow) {
    val entry = server?.firstOrNull { it.area.id == row.areaId } ?: return
    environment.jobs.start(id, OfflineJob.Kind.Area, row.areaId) { onProgress ->
      val downloader = environment.downloader() ?: error("Not signed in")
      downloader.downloadArea(id, entry, onProgress)
    }.also { started -> if (started) DownloadKeepAliveHost.start(context) }
  }

  fun startData() = askNotifications { startDataNow() }

  fun startArea(row: AreaRow) = askNotifications { startAreaNow(row) }

  toRename?.let { row ->
    var text by remember(row.areaId) { mutableStateOf(row.name) }
    AlertDialog(
      onDismissRequest = { toRename = null },
      title = { Text(stringResource(R.string.offline_rename_title)) },
      text = {
        OutlinedTextField(
          value = text,
          onValueChange = { text = it.take(120) },
          singleLine = true,
          label = { Text(stringResource(R.string.offline_rename_label)) },
          modifier = Modifier.fillMaxWidth().testTag("offlineareas.rename.field"),
        )
      },
      confirmButton = {
        TextButton(
          enabled = text.isNotBlank(),
          onClick = {
            val name = text.trim()
            toRename = null
            scope.launch {
              val client = environment.portal()
              val ok = client != null && runCatching { client.renameOfflineArea(id, row.areaId, name) }.isSuccess
              if (ok) OfflineAreaStore.rename(environment.db, id, row.areaId, name)
              renameFailed = !ok
              reload += 1
            }
          },
          modifier = Modifier.testTag("offlineareas.rename.confirm"),
        ) { Text(stringResource(R.string.offline_rename_save)) }
      },
      dismissButton = {
        TextButton(onClick = { toRename = null }, modifier = Modifier.testTag("offlineareas.rename.cancel")) {
          Text(stringResource(R.string.offline_cancel))
        }
      },
      modifier = Modifier.testTag("offlineareas.rename.dialog"),
    )
  }

  toDelete?.let { row ->
    // Say what deleting really frees: nothing when another collection still uses the same file.
    val impact by produceState<DeleteImpact?>(null, row.areaId) {
      value = OfflineAreaStore.impact(environment.db, id, row.areaId)
    }
    AlertDialog(
      onDismissRequest = { toDelete = null },
      title = { Text(stringResource(R.string.offline_delete_title)) },
      text = {
        val i = impact
        Text(
          when {
            i == null -> stringResource(R.string.offline_delete_body, row.name)
            i.sharedWithTitles.isNotEmpty() ->
              stringResource(R.string.offline_delete_body_shared, row.name, i.sharedWithTitles.joinToString(", "))
            i.freedBytes > 0 -> stringResource(R.string.offline_delete_body_frees, row.name, StorageModel.formatBytes(i.freedBytes))
            else -> stringResource(R.string.offline_delete_body, row.name)
          },
        )
      },
      confirmButton = {
        TextButton(
          onClick = {
            toDelete = null
            scope.launch {
              OfflineAreaStore.delete(environment.db, id, row.areaId)
              reload += 1
            }
          },
          modifier = Modifier.testTag("offlineareas.delete.confirm"),
        ) { Text(stringResource(R.string.offline_delete)) }
      },
      dismissButton = {
        TextButton(onClick = { toDelete = null }, modifier = Modifier.testTag("offlineareas.delete.cancel")) {
          Text(stringResource(R.string.offline_cancel))
        }
      },
      modifier = Modifier.testTag("offlineareas.delete.dialog"),
    )
  }

  Column(
    modifier = modifier
      .fillMaxSize()
      .testTag("screen.offline_areas")
      .verticalScroll(rememberScrollState())
      .padding(horizontal = Spacing.s16, vertical = Spacing.s8),
    verticalArrangement = Arrangement.spacedBy(Spacing.s12),
  ) {
    Text(stringResource(R.string.offline_areas_title), style = MaterialTheme.typography.headlineSmall)
    Text(collection.title, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)

    onDownloadArea?.let { go ->
      Button(onClick = go, enabled = online, modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("offlineareas.download_area")) {
        Text(stringResource(R.string.offline_download_area))
      }
    }

    DataCard(
      summary = summary,
      busy = running,
      canUpdate = online && !running,
      onUpdate = ::startData,
    )

    if (job != null) JobStatus(job, rows, onDismiss = { environment.jobs.dismiss(id) })

    if (renameFailed) {
      Text(
        stringResource(R.string.offline_rename_failed),
        color = MaterialTheme.colorScheme.error,
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.testTag("offlineareas.rename.error"),
      )
    }

    freeBytes?.let {
      Text(
        stringResource(R.string.offline_free_space, StorageModel.formatBytes(it)),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.testTag("offlineareas.free_space"),
      )
    }

    if (!online) {
      Text(
        stringResource(R.string.offline_no_connection),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.testTag("offlineareas.offline_note"),
      )
    }

    if (!asked) {
      Text(stringResource(R.string.offline_loading), style = MaterialTheme.typography.bodyMedium)
    } else if (rows.isEmpty()) {
      Text(
        stringResource(R.string.offline_empty),
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.testTag("offlineareas.empty"),
      )
    }

    rows.forEach { row ->
      AreaCard(
        sharedWith = sharedWith[row.areaId].orEmpty(),
        row = row,
        busy = running,
        online = online,
        onDownload = { startArea(row) },
        onUpdate = { startArea(row) },
        onDelete = { toDelete = row },
        onRename = { renameFailed = false; toRename = row },
      )
    }

    Text(
      stringResource(R.string.offline_footer),
      style = MaterialTheme.typography.bodySmall,
      color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
  }
}

@Composable
private fun DataCard(summary: DataSummary, busy: Boolean, canUpdate: Boolean, onUpdate: () -> Unit) {
  val downloaded = summary.downloadedAt != null
  Card(Modifier.fillMaxWidth().testTag("offlineareas.data")) {
    Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Text(stringResource(R.string.offline_data_title), style = MaterialTheme.typography.titleSmall)
      Text(
        if (downloaded) {
          stringResource(R.string.offline_data_summary, summary.layers, summary.features, relative(summary.downloadedAt))
        } else {
          stringResource(R.string.offline_data_none)
        },
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.testTag("offlineareas.data.summary"),
      )
      Text(
        stringResource(if (downloaded) R.string.offline_data_hint else R.string.offline_data_download_hint),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
      OutlinedButton(
        onClick = onUpdate,
        enabled = canUpdate,
        modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("offlineareas.update_data"),
      ) {
        Text(stringResource(if (downloaded) R.string.offline_data_update else R.string.offline_data_download))
      }
      if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    }
  }
}

/** What the running (or just finished) download is doing, with the portal's refusals in the warn colour. */
@Composable
private fun JobStatus(job: OfflineJob, rows: List<AreaRow>, onDismiss: () -> Unit) {
  val p = job.progress
  Column(Modifier.fillMaxWidth().testTag("offlineareas.job"), verticalArrangement = Arrangement.spacedBy(Spacing.s4)) {
    if (job.running) {
      val name = job.areaId?.let { a -> rows.firstOrNull { it.areaId == a }?.name }
        ?: p?.detail?.takeIf { it.isNotBlank() }
      val prepPercent = p?.takeIf { it.phase == "preparing" }?.prepPercent
      val percent = prepPercent ?: p?.let { OfflineAreasModel.percent(it.packageBytes, it.packageTotal) }
      Text(
        when {
          p == null -> stringResource(R.string.offline_working)
          prepPercent != null -> stringResource(R.string.offline_preparing_percent, prepPercent)
          p.phase == "packages" && name != null && percent != null ->
            stringResource(R.string.offline_downloading_percent, name, percent)
          p.phase == "packages" && name != null -> stringResource(R.string.offline_downloading, name)
          p.phase == "features" -> stringResource(R.string.offline_downloading_features, p.layers, p.features)
          else -> stringResource(R.string.offline_working)
        },
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.testTag("offlineareas.job.text"),
      )
      if (percent != null) {
        LinearProgressIndicator(progress = { percent / 100f }, modifier = Modifier.fillMaxWidth().height(6.dp).testTag("offlineareas.progress"))
      }
      Text(
        stringResource(R.string.offline_continues),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
    }
    if (!job.running && job.error == null && p != null && p.reusedMaps > 0) {
      Text(
        if (p.reusedMaps >= p.mapsTotal) stringResource(R.string.offline_map_reused)
        else stringResource(R.string.offline_maps_reused_some, p.reusedMaps, p.mapsTotal),
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.testTag("offlineareas.job.reused"),
      )
    }
    job.error?.let {
      Text(
        stringResource(R.string.offline_job_error, it),
        color = MaterialTheme.colorScheme.error,
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.testTag("offlineareas.job.error"),
      )
    }
    val shortfalls = p?.shortfalls.orEmpty()
    if (shortfalls.isNotEmpty() && !job.running) {
      Text(stringResource(R.string.offline_shortfalls_title), color = Contour.colors.warn, style = MaterialTheme.typography.bodySmall)
      shortfalls.forEach {
        Text(it, color = Contour.colors.warn, style = MaterialTheme.typography.bodySmall)
      }
    }
    // Nothing above to dismiss after a clean finish: the button alone would read as a stray OK.
    if (!job.running && (job.error != null || shortfalls.isNotEmpty())) {
      TextButton(onClick = onDismiss, modifier = Modifier.testTag("offlineareas.job.dismiss")) {
        Text(stringResource(R.string.offline_dismiss))
      }
    }
  }
}

@Composable
private fun AreaCard(
  sharedWith: List<String> = emptyList(),
  row: AreaRow,
  busy: Boolean,
  online: Boolean,
  onDownload: () -> Unit,
  onUpdate: () -> Unit,
  onDelete: () -> Unit,
  onRename: () -> Unit,
) {
  val warn = row.state == AreaState.Failed || row.state == AreaState.UpdateAvailable
  Card(
    Modifier.fillMaxWidth().testTag("offlineareas.area.${row.areaId}"),
    colors = if (warn) CardDefaults.cardColors(containerColor = Contour.colors.warn.copy(alpha = 0.12f)) else CardDefaults.cardColors(),
  ) {
    Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(row.name, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
        if (row.state == AreaState.Ready) {
          // Decoration only: TalkBack reads the state text, not the mark.
          Text("\u2713 ", style = MaterialTheme.typography.labelMedium, color = Contour.colors.success, modifier = Modifier.clearAndSetSemantics {})
        }
        Text(
          stringResource(
            when (row.state) {
              AreaState.Ready -> R.string.offline_state_ready
              AreaState.UpdateAvailable -> R.string.offline_state_update
              AreaState.NotDownloaded -> R.string.offline_state_not_downloaded
              AreaState.Preparing -> R.string.offline_state_preparing_short
              AreaState.Failed -> R.string.offline_state_failed_short
              AreaState.OnDeviceOnly -> R.string.offline_state_device_only
            },
          ),
          style = MaterialTheme.typography.labelMedium,
          color = when (row.state) {
            AreaState.Ready -> Contour.colors.success
            AreaState.UpdateAvailable, AreaState.Failed -> Contour.colors.warn
            else -> MaterialTheme.colorScheme.onSurfaceVariant
          },
          modifier = Modifier.testTag("offlineareas.state.${row.areaId}"),
        )
      }
      val meta = buildList {
        row.sizeBytes?.let { add(StorageModel.formatBytes(it)) }
        if (row.minZoom != null && row.maxZoom != null) add(stringResource(R.string.offline_meta_zoom, row.minZoom, row.maxZoom))
        row.downloadedAt?.let { add(stringResource(R.string.offline_meta_downloaded, relative(it))) }
      }
      if (meta.isNotEmpty()) {
        Text(
          meta.joinToString(" · "),
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.testTag("offlineareas.meta.${row.areaId}"),
        )
      }
      if (sharedWith.isNotEmpty()) {
        Text(
          stringResource(R.string.offline_shared_with, sharedWith.joinToString(", ")),
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.testTag("offlineareas.shared.${row.areaId}"),
        )
      }
      when (row.state) {
        AreaState.Preparing -> {
          Text(
            row.prepPercent?.let { stringResource(R.string.offline_preparing_percent, it) } ?: stringResource(R.string.offline_state_preparing),
            style = MaterialTheme.typography.bodySmall,
          )
          row.prepPercent?.let { LinearProgressIndicator(progress = { it / 100f }, modifier = Modifier.fillMaxWidth().height(6.dp)) }
        }
        AreaState.Failed -> Text(
          row.failure?.takeIf { it.isNotBlank() } ?: stringResource(R.string.offline_state_failed),
          style = MaterialTheme.typography.bodySmall,
        )
        else -> Unit
      }
      Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        if (row.canDownload) {
          Button(onClick = onDownload, enabled = online && !busy, modifier = Modifier.heightIn(min = 48.dp).testTag("offlineareas.download.${row.areaId}")) {
            Text(stringResource(R.string.offline_download))
          }
        }
        if (row.canUpdate) {
          Button(onClick = onUpdate, enabled = online && !busy, modifier = Modifier.heightIn(min = 48.dp).testTag("offlineareas.update.${row.areaId}")) {
            Text(stringResource(R.string.offline_update))
          }
        }
        if (row.canRename) {
          OutlinedButton(onClick = onRename, enabled = online && !busy, modifier = Modifier.heightIn(min = 48.dp).testTag("offlineareas.rename.${row.areaId}")) {
            Text(stringResource(R.string.offline_rename))
          }
        }
        if (row.canDelete) {
          OutlinedButton(onClick = onDelete, enabled = !busy, modifier = Modifier.heightIn(min = 48.dp).testTag("offlineareas.delete.${row.areaId}")) {
            Text(stringResource(R.string.offline_delete))
          }
        }
      }
    }
  }
}

/** "6 hours ago", from an ISO time; the text itself when it does not parse. */
internal fun relative(iso: String?): String {
  if (iso == null) return ""
  return runCatching {
    DateUtils.getRelativeTimeSpanString(
      Instant.parse(iso).toEpochMilli(),
      System.currentTimeMillis(),
      DateUtils.MINUTE_IN_MILLIS,
    ).toString()
  }.getOrDefault(iso)
}
