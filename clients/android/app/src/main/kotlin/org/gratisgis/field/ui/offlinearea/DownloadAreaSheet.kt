// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.offlinearea

import android.os.StatFs
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.FieldSheet
import org.gratisgis.field.core.design.SheetSnap
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.network.ItemSummary
import org.gratisgis.field.core.network.OfflineEstimateOption
import org.gratisgis.field.core.network.OfflineEstimateRequest
import org.gratisgis.field.core.network.PortalError
import org.gratisgis.field.feature.map.MapController
import org.gratisgis.field.feature.offline.DetailChoice
import org.gratisgis.field.feature.offline.OfflineDownloadPlan
import org.gratisgis.field.feature.offline.OfflineJob
import org.gratisgis.field.feature.offline.OverLimitReason
import org.gratisgis.field.feature.offline.StorageModel
import org.gratisgis.field.feature.offline.StreetsCoverage
import org.gratisgis.field.feature.sync.DownloadFailure

/** What the portal said about the box, for the sheet. */
private sealed interface Estimate {
  data object Loading : Estimate
  data class Ok(val options: List<OfflineEstimateOption>, val coverage: List<Double>? = null) : Estimate

  /** The owner has not allowed people to choose their own area. */
  data object NotAllowed : Estimate

  /** The box is not a valid one, or the portal did not answer. */
  data object Failed : Estimate
}

/**
 * Download what the map shows, data and basemap in one step (Field Maps' way): the box is the part of the map on
 * screen above this sheet, so moving or zooming the map changes it. The person picks the detail and any imagery
 * the owner allows, sees one total, and presses Download. The portal builds the maps; the records come as they
 * always do. The download is one job per collection, so it carries on when the sheet is closed.
 */
@Composable
fun DownloadAreaSheet(
  app: FieldApplication,
  collection: ItemSummary,
  controller: MapController,
  onClose: () -> Unit,
  onCoveredHeightChange: (Dp) -> Unit,
  modifier: Modifier = Modifier,
) {
  val density = LocalDensity.current
  val context = LocalContext.current
  var snap by remember { mutableStateOf(SheetSnap.Half) }
  var coveredPx by remember { mutableIntStateOf(0) }
  var detail by remember { mutableStateOf(DetailChoice.Standard) }
  // True once a download was started from this opening of the sheet; only then does the button turn into Close.
  var startedHere by remember { mutableStateOf(false) }
  var ticked by remember { mutableStateOf<Set<String>>(emptySet()) }
  val online by app.connectivity.online.collectAsStateWithLifecycle()
  val job = app.offlineJobs.jobs.collectAsStateWithLifecycle().value[collection.id]
  val running = job?.running == true

  // The box: the part of the map above the sheet, read when the map stops moving.
  val stops by controller.cameraStops.collectAsStateWithLifecycle()
  val box by produceState<List<Double>?>(null, stops, coveredPx) {
    delay(200)
    value = controller.viewArea(coveredPx)?.let { v ->
      listOf(v.west.coerceIn(-180.0, 180.0), v.south.coerceIn(-90.0, 90.0), v.east.coerceIn(-180.0, 180.0), v.north.coerceIn(-90.0, 90.0))
    }
  }

  // What each map would cost for this box at this detail, asked of the portal once the map has settled.
  val estimate by produceState<Estimate>(Estimate.Loading, box, detail, online) {
    val b = box
    val client = app.portal
    if (b == null || client == null || !online) { value = Estimate.Loading; return@produceState }
    value = Estimate.Loading
    delay(400)
    value = try {
      client.estimateOffline(collection.id, OfflineEstimateRequest(bbox = b, maxZoom = detail.maxZoom)).let { Estimate.Ok(it.options, it.coverage) }
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (e: PortalError) {
      if (e.status == 403) Estimate.NotAllowed else Estimate.Failed
    } catch (e: Exception) {
      Estimate.Failed
    }
  }

  // The records already on the phone, to say how many the download holds when it is an update.
  val records by produceState<Int?>(null, collection.id, job?.serial, running) {
    value = withContext(Dispatchers.IO) { runCatching { app.db.features().countForCollection(collection.id) }.getOrNull()?.takeIf { it > 0 } }
  }
  val freeBytes by produceState<Long?>(null, running) {
    value = withContext(Dispatchers.IO) { runCatching { StatFs(context.filesDir.path).availableBytes }.getOrNull() }
  }

  val options = (estimate as? Estimate.Ok)?.options.orEmpty()
  val plan = OfflineDownloadPlan(detail = detail, imageryIds = ticked, options = options, recordCount = records)
  val short = freeBytes?.let { it < plan.estimatedBytes * 3 / 2 } == true

  DisposableEffect(Unit) { onDispose { onCoveredHeightChange(Dp(0f)) } }

  val defaultName = stringResource(R.string.dl_area_name_dated, java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.MEDIUM, java.text.DateFormat.SHORT).format(java.util.Date()))
  // The person can name the area; left alone, it keeps the dated default.
  var typedName by remember { mutableStateOf<String?>(null) }
  val areaName = (typedName ?: defaultName).trim().ifEmpty { defaultName }
  val imageryName = stringResource(R.string.dl_imagery)

  FieldSheet(
    snap = snap,
    onSnapChange = { snap = it },
    handleDescription = stringResource(R.string.dl_handle),
    stateDescription = stringResource(if (snap == SheetSnap.Half) R.string.form_sheet_half else R.string.form_sheet_full),
    modifier = modifier.testTag("dlarea.sheet"),
    halfFraction = 0.5f,
    fullFraction = 0.92f,
    onCoveredHeightChange = { dp ->
      coveredPx = with(density) { dp.roundToPx() }
      onCoveredHeightChange(dp)
    },
    handleTag = "dlarea.handle",
  ) {
    Column(
      Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = Spacing.gutter),
      verticalArrangement = Arrangement.spacedBy(Spacing.s12),
    ) {
      Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(stringResource(R.string.dl_title), style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
        TextButton(onClick = onClose, modifier = Modifier.testTag("dlarea.close")) { Text(stringResource(R.string.dl_close)) }
      }
      Text(stringResource(R.string.dl_intro), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)

      when {
        !online -> Note(stringResource(R.string.dl_needs_connection), "dlarea.offline")
        estimate is Estimate.NotAllowed -> Note(stringResource(R.string.dl_not_allowed_collection), "dlarea.not_allowed")
        estimate is Estimate.Failed -> Note(stringResource(R.string.dl_estimate_failed), "dlarea.estimate_failed")
        estimate is Estimate.Loading -> Text(stringResource(R.string.dl_measuring), style = MaterialTheme.typography.bodyMedium)
        else -> {
          androidx.compose.material3.OutlinedTextField(
            value = typedName ?: defaultName,
            onValueChange = { typedName = it.take(120) },
            singleLine = true,
            enabled = !running,
            label = { Text(stringResource(R.string.dl_name_label)) },
            modifier = Modifier.fillMaxWidth().testTag("dlarea.name"),
          )
          Text(stringResource(R.string.dl_detail_title), style = MaterialTheme.typography.titleSmall)
          Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8)) {
            FilterChip(
              selected = detail == DetailChoice.Standard,
              onClick = { detail = DetailChoice.Standard },
              label = { Text(stringResource(R.string.dl_detail_standard)) },
              enabled = !running,
              modifier = Modifier.heightIn(min = 48.dp).testTag("dlarea.detail.standard"),
            )
            FilterChip(
              selected = detail == DetailChoice.CloseUp,
              onClick = { detail = DetailChoice.CloseUp },
              label = { Text(stringResource(R.string.dl_detail_close)) },
              enabled = !running,
              modifier = Modifier.heightIn(min = 48.dp).testTag("dlarea.detail.close"),
            )
          }

          Text(stringResource(R.string.dl_maps_title), style = MaterialTheme.typography.titleSmall)
          val streets = options.firstOrNull { it.basemapId == null }
          streets?.let { MapRow(it.name, sizeOf(it), checked = true, enabled = false, note = null, hint = null, tag = "dlarea.map.streets") {} }
          plan.imagery.forEach { o ->
            MapRow(
              name = o.name,
              size = sizeOf(o),
              checked = o.basemapId in ticked && o.allowed,
              enabled = o.allowed && !running,
              note = if (o.allowed) null else stringResource(R.string.dl_not_allowed_map),
              hint = if (o.allowed && o.detailCapped && plan.detail == DetailChoice.CloseUp) stringResource(R.string.dl_same_detail) else null,
              tag = "dlarea.map.${o.basemapId}",
            ) { ticked = plan.toggled(o.basemapId!!).imageryIds }
          }

          val parts = buildList {
            records?.let { add(pluralStringResource(R.plurals.dl_records, it, it)) }
            addAll(plan.chosenNames())
          }
          Text(
            stringResource(R.string.dl_total, StorageModel.formatBytes(plan.estimatedBytes), parts.joinToString(", ")),
            style = MaterialTheme.typography.titleMedium,
            color = if (plan.overLimit) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface,
            modifier = Modifier.testTag("dlarea.total"),
          )
          // The streets file may cover only part of the world (an operator's regional mirror). Say so before the wait.
          box?.let { b ->
            when (StreetsCoverage.of(b, (estimate as? Estimate.Ok)?.coverage)) {
              StreetsCoverage.None -> Note(stringResource(R.string.dl_coverage_none), "dlarea.coverage_none")
              StreetsCoverage.Partly -> Note(stringResource(R.string.dl_coverage_partly), "dlarea.coverage_partly")
              StreetsCoverage.Full -> Unit
            }
          }
          plan.overLimitReason()?.let { reason ->
            Text(
              stringResource(
                when (reason) {
                  OverLimitReason.Streets -> R.string.dl_over_streets
                  OverLimitReason.Imagery -> R.string.dl_over_imagery
                  OverLimitReason.CloseUp -> R.string.dl_over_close
                },
              ),
              color = MaterialTheme.colorScheme.error,
              style = MaterialTheme.typography.bodyMedium,
              modifier = Modifier.testTag("dlarea.over"),
            )
          }
          if (plan.largeDownload && !plan.overLimit) Note(stringResource(R.string.dl_large), "dlarea.large")
          if (short) Note(stringResource(R.string.dl_no_space, StorageModel.formatBytes(freeBytes ?: 0)), "dlarea.no_space")
        }
      }

      if (job != null) Progress(job)

      val account = app.accountScope()
      // Once the download has finished the button is a Close button, so it never reads as "download again".
      val finished = startedHere && job != null && !running && job.error == null
      val ready = finished || online && estimate is Estimate.Ok && box != null && !plan.overLimit && !short && !running && account != null
      val askNotifications = org.gratisgis.field.feature.offline.rememberNotificationAsk()
      Button(
        onClick = {
          if (finished) { onClose(); return@Button }
          askNotifications {
          val b = box ?: return@askNotifications
          val scope = account ?: return@askNotifications
          val chosen = plan.requestedBasemapIds()
          val maxZoom = detail.maxZoom
          app.offlineJobs.dismiss(collection.id)
          app.offlineJobs.start(collection.id, OfflineJob.Kind.Collection) { onProgress ->
            val downloader = app.offlineEnvironment.downloader() ?: throw DownloadFailure(DownloadFailure.Code.NotConnected)
            downloader.download(collection, scope, onProgress, clipBox = b)
            try {
              downloader.downloadPersonalArea(collection.id, areaName, b, maxZoom, chosen, imageryName, onProgress)
            } catch (e: DownloadFailure) {
              throw e.withRecordsSaved()
            } catch (e: kotlinx.coroutines.CancellationException) {
              throw e
            } catch (e: Exception) {
              // The records arrived; only the map step failed (a dropped connection, say).
              throw DownloadFailure(DownloadFailure.Code.MapFailed, e.message, recordsSaved = true)
            }
          }.also { started ->
            // Keep the process alive if the person leaves the app or locks the phone while it runs.
            if (started) {
              startedHere = true
              org.gratisgis.field.feature.offline.DownloadKeepAliveHost.start(context)
            }
          }
          }
        },
        enabled = ready,
        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("dlarea.download"),
      ) { Text(stringResource(if (running) R.string.dl_button_busy else if (finished) R.string.dl_close else R.string.dl_button)) }
      Text(
        stringResource(R.string.dl_continues),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
    }
  }
}

private fun sizeOf(o: OfflineEstimateOption): String = StorageModel.formatBytes(o.estimatedBytes)

@Composable
private fun Note(text: String, tag: String) {
  Text(text, style = MaterialTheme.typography.bodyMedium, color = Contour.colors.warn, modifier = Modifier.testTag(tag))
}

@Composable
private fun MapRow(name: String, size: String, checked: Boolean, enabled: Boolean, note: String?, hint: String? = null, tag: String, onToggle: () -> Unit) {
  Row(
    Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(enabled = enabled, role = Role.Checkbox, onClick = onToggle).testTag(tag),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
  ) {
    Checkbox(checked = checked, onCheckedChange = null, enabled = enabled)
    Column(Modifier.weight(1f)) {
      Text(name, style = MaterialTheme.typography.bodyLarge)
      (note ?: hint)?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
    }
    if (note == null) Text(size, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
  }
}

@Composable
private fun Progress(job: OfflineJob) {
  val p = job.progress
  Column(Modifier.fillMaxWidth().testTag("dlarea.job"), verticalArrangement = Arrangement.spacedBy(Spacing.s4)) {
    if (job.running) {
      val pct = p?.prepPercent
      val eta = p?.prepEtaSeconds
      val packagesTotal = p?.packageTotal
      Text(
        when {
          p?.phase == "preparing" && pct != null && eta != null ->
            stringResource(R.string.dl_preparing_pct_eta, pct, ((eta + 59) / 60).coerceAtLeast(1))
          p?.phase == "preparing" && pct != null -> stringResource(R.string.dl_preparing_pct, pct)
          p?.phase == "packages" && packagesTotal != null && packagesTotal > 0 ->
            stringResource(R.string.dl_downloading_map_of, StorageModel.formatBytes(p.packageBytes), StorageModel.formatBytes(packagesTotal))
          p?.phase == "preparing" -> stringResource(R.string.dl_preparing)
          p?.phase == "packages" -> stringResource(R.string.dl_downloading_map)
          else -> stringResource(R.string.dl_downloading_records)
        },
        style = MaterialTheme.typography.bodyMedium,
        modifier = Modifier.testTag("dlarea.job.text"),
      )
      val total = p?.packageTotal
      if (p?.phase == "packages" && total != null && total > 0) {
        LinearProgressIndicator(progress = { (p.packageBytes.coerceIn(0, total).toFloat() / total) }, modifier = Modifier.fillMaxWidth())
      } else if (p?.phase == "preparing" && pct != null) {
        LinearProgressIndicator(progress = { pct / 100f }, modifier = Modifier.fillMaxWidth())
      } else {
        LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
      }
    } else if (job.error != null) {
      val failure = job.failure
      val text = when (failure?.code) {
        DownloadFailure.Code.NotConnected -> stringResource(R.string.dl_err_not_connected)
        DownloadFailure.Code.AreaGone -> stringResource(R.string.dl_err_gone)
        DownloadFailure.Code.MapNotReady -> stringResource(R.string.dl_err_slow)
        DownloadFailure.Code.MapFailed ->
          failure.detail?.let { stringResource(R.string.dl_err_map_reason, it) } ?: stringResource(R.string.dl_err_map)
        null -> stringResource(R.string.dl_error, job.error ?: "")
      }
      Text(text, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("dlarea.job.error"))
      if (failure?.recordsSaved == true) {
        Text(stringResource(R.string.dl_records_saved), style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("dlarea.job.records_saved"))
      }
    } else {
      Text(stringResource(R.string.dl_done), style = MaterialTheme.typography.titleSmall, modifier = Modifier.testTag("dlarea.job.done"))
      if (p != null && p.reusedMaps > 0) {
        Text(
          if (p.reusedMaps >= p.mapsTotal) stringResource(R.string.dl_map_reused)
          else stringResource(R.string.dl_maps_reused_some, p.reusedMaps, p.mapsTotal),
          style = MaterialTheme.typography.bodyMedium,
          modifier = Modifier.testTag("dlarea.job.reused"),
        )
      }
      // The streets arrived but an imagery map could not be built: say so, with the portal's words.
      p?.imageryFailure?.let { why ->
        Text(
          if (why.isNotBlank()) stringResource(R.string.dl_err_map_reason, why) else stringResource(R.string.dl_err_map),
          style = MaterialTheme.typography.bodyMedium,
          color = MaterialTheme.colorScheme.error,
          modifier = Modifier.testTag("dlarea.job.imagery_failed"),
        )
      }
      val skipped = p?.skippedTiles ?: 0
      if (skipped > 0) {
        Text(
          pluralStringResource(R.plurals.dl_skipped_tiles, skipped, skipped),
          style = MaterialTheme.typography.bodyMedium,
          modifier = Modifier.testTag("dlarea.job.skipped"),
        )
      }
    }
  }
}
