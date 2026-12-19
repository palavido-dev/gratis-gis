// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.voicespike

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider

// THROWAWAY SPIKE. A separate launcher entry ("Voice spike"). It needs no sign-in and no server.
class VoiceSpikeActivity : ComponentActivity() {
  private val model: SpikeModel by viewModels()

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    setContent {
      MaterialTheme {
        Surface(Modifier.fillMaxSize()) {
          SpikeScreen(
            model = model,
            onStart = { startWithPermissions() },
            onStop = {
              model.stopSession()
              stopService(Intent(this, VoiceSpikeService::class.java))
            },
            onShare = { share() },
          )
        }
      }
    }
  }

  private var pendingStart = false

  private val permissionLauncher =
    registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
      if (grants[Manifest.permission.RECORD_AUDIO] == true || hasMic()) {
        if (pendingStart) beginSession()
      } else {
        model.status = "Microphone permission is needed"
      }
      pendingStart = false
    }

  private fun hasMic() =
    ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

  private fun startWithPermissions() {
    val wanted = buildList {
      add(Manifest.permission.RECORD_AUDIO)
      add(Manifest.permission.ACCESS_FINE_LOCATION)
      if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
    }
    val missing = wanted.filter {
      ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
    }
    if (missing.isEmpty()) {
      beginSession()
    } else {
      pendingStart = true
      permissionLauncher.launch(missing.toTypedArray())
    }
  }

  private fun beginSession() {
    ContextCompat.startForegroundService(this, Intent(this, VoiceSpikeService::class.java))
    model.startSession()
    applyScreenFlag()
  }

  private fun applyScreenFlag() {
    if (model.keepScreenOn) {
      window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    } else {
      window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
  }

  private fun share() {
    val file = model.exportFile()
    val uri = FileProvider.getUriForFile(this, "$packageName.diagnostics", file)
    val send = Intent(Intent.ACTION_SEND).apply {
      type = "text/plain"
      putExtra(Intent.EXTRA_STREAM, uri)
      putExtra(Intent.EXTRA_SUBJECT, "Voice spike log")
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    startActivity(Intent.createChooser(send, "Share the voice spike log"))
  }
}

@Composable
private fun SpikeScreen(model: SpikeModel, onStart: () -> Unit, onStop: () -> Unit, onShare: () -> Unit) {
  // Reading version makes this recompose whenever the session changes.
  @Suppress("UNUSED_VARIABLE") val v = model.version
  Column(
    Modifier.fillMaxSize().systemBarsPadding().padding(16.dp).verticalScroll(rememberScrollState()),
    verticalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    Text("Voice collection spike", style = MaterialTheme.typography.headlineSmall)
    Text("Throwaway test. Not part of the real app.", style = MaterialTheme.typography.bodySmall)
    when (model.phase) {
      SpikePhase.SETUP -> Setup(model, onStart)
      SpikePhase.RUNNING -> Running(model, onStop)
      SpikePhase.REVIEW -> Review(model, onShare)
    }
  }
}

@Composable
private fun Choice(title: String, options: List<String>, selected: String, onPick: (String) -> Unit) {
  Text(title, style = MaterialTheme.typography.titleSmall)
  Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
    options.forEach { o -> FilterChip(selected = o == selected, onClick = { onPick(o) }, label = { Text(o) }) }
  }
}

@Composable
private fun Setup(model: SpikeModel, onStart: () -> Unit) {
  Text("Collection: ${SampleCollection.NAME}")
  Text(
    "Say: point, species coyote brush, cover forty, height two point five, count three, condition healthy, " +
      "flowering yes. Also: undo, read back, done (or save, submit), pause, resume, note ...",
    style = MaterialTheme.typography.bodySmall,
  )
  Text("Species: " + SampleCollection.species.joinToString(", "), style = MaterialTheme.typography.bodySmall)
  Choice("Microphone", listOf("Phone mic", "Wired", "Bluetooth"), model.micChoice) { model.micChoice = it }
  Choice("Wind", listOf("Calm", "Breezy", "Windy"), model.windChoice) { model.windChoice = it }
  Choice("Read-back", listOf("Tones only", "Tones and speech"), if (model.speakBack) "Tones and speech" else "Tones only") {
    model.speakBack = it == "Tones and speech"
  }
  Choice("Screen", listOf("Stay on", "Allow to lock"), if (model.keepScreenOn) "Stay on" else "Allow to lock") {
    model.keepScreenOn = it == "Stay on"
  }
  Text(model.status, style = MaterialTheme.typography.bodySmall)
  Button(onClick = onStart, modifier = Modifier.fillMaxWidth()) { Text("Start listening") }
}

@Composable
private fun Running(model: SpikeModel, onStop: () -> Unit) {
  Text(model.status, style = MaterialTheme.typography.titleLarge)
  Text(model.gpsText)
  Text(
    if (model.session.paused) "PAUSED. Say resume." else model.session.readBack(),
    style = MaterialTheme.typography.headlineSmall,
    fontSize = 24.sp,
  )
  Text("Points so far: ${model.session.records.size}")
  Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
    OutlinedButton(onClick = { model.togglePause() }) { Text(if (model.session.paused) "Resume" else "Pause") }
    Button(onClick = onStop) { Text("Stop and review") }
  }
  Text("What it heard", style = MaterialTheme.typography.titleSmall)
  model.lines.take(10).forEach { l ->
    Text(
      "\"${l.alternatives.first()}\"\n  -> ${l.parsed.ifBlank { "(nothing)" }}",
      color = if (l.rejected) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface,
      style = MaterialTheme.typography.bodyMedium,
    )
  }
}

@Composable
private fun Review(model: SpikeModel, onShare: () -> Unit) {
  Text(model.summaryText(), style = MaterialTheme.typography.bodyMedium)
  OutlinedTextField(
    value = model.said,
    onValueChange = { model.said = it.filter(Char::isDigit) },
    label = { Text("How many values did you actually say?") },
    modifier = Modifier.fillMaxWidth(),
  )
  OutlinedTextField(
    value = model.notes,
    onValueChange = { model.notes = it },
    label = { Text("Notes (place, what went wrong)") },
    modifier = Modifier.fillMaxWidth(),
  )
  Text("Tap a value that is WRONG to mark it (red).", style = MaterialTheme.typography.titleSmall)
  model.session.records.forEach { r ->
    Text(
      "Point ${r.number}  ±${r.fix?.accuracyM?.let { "%.1f".format(it) } ?: "no fix"} m" +
        if (r.belowRequirement) "  (below requirement)" else "",
      style = MaterialTheme.typography.titleSmall,
    )
    r.values.forEach { (key, e) ->
      FilterChip(
        selected = e.markedWrong,
        onClick = { model.toggleWrong(r, key) },
        label = {
          Text(
            "${e.field.label}: ${e.value}  [said \"${e.heard}\"" +
              (if (e.engineConfidence >= 0f) ", conf %.2f".format(e.engineConfidence) else "") + "]",
          )
        },
      )
    }
  }
  Button(onClick = onShare, modifier = Modifier.fillMaxWidth()) { Text("Share log") }
  OutlinedButton(onClick = { model.backToSetup() }, modifier = Modifier.fillMaxWidth()) { Text("New session") }
}
