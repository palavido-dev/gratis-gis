// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.voicespike

import android.annotation.SuppressLint
import android.app.Application
import android.content.Context
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.speech.tts.TextToSpeech
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

// THROWAWAY SPIKE. Wires the recognizer, the parser, the session, GPS, tones and the log together.

enum class SpikePhase { SETUP, RUNNING, REVIEW }

data class LogLine(
  val atMs: Long,
  val alternatives: List<String>,
  val confidences: List<Float>,
  val usedIndex: Int,
  val parsed: String,
  val rejected: Boolean,
)

class SpikeModel(app: Application) : AndroidViewModel(app) {
  var phase by mutableStateOf(SpikePhase.SETUP)
  var micChoice by mutableStateOf("Phone mic")
  var windChoice by mutableStateOf("Calm")
  var speakBack by mutableStateOf(false)
  var keepScreenOn by mutableStateOf(true)
  var status by mutableStateOf("Not started")
  var gpsText by mutableStateOf("Waiting for GPS")
  var said by mutableStateOf("")
  var notes by mutableStateOf("")
  var version by mutableIntStateOf(0)
    private set

  var session = VoiceSession()
    private set
  val lines = mutableStateListOf<LogLine>()

  private var loop: SpeechLoop? = null
  private var tone: ToneGenerator? = null
  private var tts: TextToSpeech? = null
  private var ttsReady = false
  private var lastLocation: Location? = null
  private var startedAtMs = 0L
  private var endedAtMs = 0L
  private var batteryStart = -1
  private var batteryEnd = -1
  private var inputDevices = ""
  private var engineKind = "none"
  private var loopStats = JSONObject()
  private var pendingNote = false

  private val ctx: Context get() = getApplication<Application>().applicationContext

  @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
  private val locationListener = object : LocationListener {
    override fun onLocationChanged(location: Location) {
      lastLocation = location
      gpsText = "GPS ±${"%.1f".format(location.accuracy)} m"
    }
    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) = Unit
    override fun onProviderEnabled(provider: String) = Unit
    override fun onProviderDisabled(provider: String) {
      gpsText = "GPS is off"
    }
  }

  @SuppressLint("MissingPermission")
  fun startSession() {
    session = VoiceSession(requiredAccuracyM = 10f)
    lines.clear()
    startedAtMs = System.currentTimeMillis()
    batteryStart = battery()
    inputDevices = describeInputs()
    tone = runCatching { ToneGenerator(android.media.AudioManager.STREAM_MUSIC, 85) }.getOrNull()
    if (tts == null) {
      tts = TextToSpeech(ctx) { s -> ttsReady = s == TextToSpeech.SUCCESS }
    }
    runCatching {
      val lm = ctx.getSystemService(Context.LOCATION_SERVICE) as LocationManager
      lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, 1000L, 0f, locationListener)
    }.onFailure { gpsText = "No GPS: ${it.message}" }
    val l = SpeechLoop(ctx, ::onHeard) { status = it }
    loop = l
    if (!l.start()) {
      phase = SpikePhase.SETUP
      return
    }
    engineKind = l.engineKind
    phase = SpikePhase.RUNNING
    bump()
  }

  fun stopSession() {
    val l = loop
    if (l != null) {
      loopStats = JSONObject()
        .put("engine", l.engineKind)
        .put("restarts", l.restarts)
        .put("noMatchOrTimeout", l.noMatchCount)
        .put("hardErrors", l.errorCount)
        .put("maxRestartGapMs", l.maxRestartGapMs)
        .put("totalRestartGapMs", l.totalRestartGapMs)
        .put("errorCodes", JSONObject(l.errors.mapKeys { it.key.toString() }))
      l.stop()
    }
    loop = null
    runCatching {
      (ctx.getSystemService(Context.LOCATION_SERVICE) as LocationManager).removeUpdates(locationListener)
    }
    tone?.release()
    tone = null
    endedAtMs = System.currentTimeMillis()
    batteryEnd = battery()
    if (phase == SpikePhase.RUNNING) phase = SpikePhase.REVIEW
    bump()
  }

  fun backToSetup() {
    phase = SpikePhase.SETUP
    bump()
  }

  fun togglePause() {
    val ev = if (session.paused) VoiceEvent.Resume else VoiceEvent.Pause
    session.apply(ev, null, 1f, System.currentTimeMillis())
    bump()
  }

  fun toggleWrong(record: VoiceRecord, key: String) {
    record.values[key]?.let { it.markedWrong = !it.markedWrong }
    bump()
  }

  private fun onHeard(h: Heard) {
    val now = h.atMs
    // Use the engine's first guess. Only if it contains nothing usable, try its other guesses.
    var used = 0
    val ctxFilled = ParseContext(session.current?.values?.keys?.toSet() ?: emptySet())
    // "note" said alone: the next thing said, whatever it is, is the note.
    var events: List<VoiceEvent> = if (pendingNote) {
      pendingNote = false
      listOf(VoiceEvent.Note(h.alternatives[0]))
    } else {
      VoiceParser.parse(h.alternatives[0], ctxFilled)
    }
    if (events.size == 1 && (events[0] as? VoiceEvent.Note)?.text?.isBlank() == true) pendingNote = true
    if (events.none { it !is VoiceEvent.Unrecognized }) {
      for (i in 1 until h.alternatives.size) {
        val e = VoiceParser.parse(h.alternatives[i], ctxFilled)
        if (e.any { it !is VoiceEvent.Unrecognized }) {
          events = e
          used = i
          break
        }
      }
    }
    val conf = h.confidences.getOrNull(used) ?: -1f
    val fix = currentFix()
    val outcomes = events.map { session.apply(it, fix, conf, now) }
    val anyRejected = outcomes.any { it.cue == Cue.REJECTED } || events.isEmpty()
    val parsed = events.joinToString("; ") { describe(it) }
    lines.add(0, LogLine(now, h.alternatives, h.confidences, used, parsed, anyRejected))
    playCue(outcomes)
    bump()
  }

  private fun playCue(outcomes: List<Outcome>) {
    if (outcomes.isEmpty()) return
    val cue = when {
      outcomes.any { it.cue == Cue.REJECTED } -> Cue.REJECTED
      else -> outcomes.last { it.cue != Cue.NONE }.cue
    }
    val t = tone
    when (cue) {
      Cue.POINT -> t?.startTone(ToneGenerator.TONE_PROP_ACK, 200)
      Cue.BAD_FIX -> t?.startTone(ToneGenerator.TONE_SUP_RADIO_NOTAVAIL, 400)
      Cue.VALUE -> t?.startTone(ToneGenerator.TONE_PROP_BEEP, 150)
      Cue.VALUE_FUZZY -> t?.startTone(ToneGenerator.TONE_PROP_BEEP2, 250)
      Cue.UNDO -> t?.startTone(ToneGenerator.TONE_PROP_NACK, 200)
      Cue.REJECTED -> t?.startTone(ToneGenerator.TONE_SUP_ERROR, 300)
      Cue.PAUSED, Cue.RESUMED -> t?.startTone(ToneGenerator.TONE_PROP_PROMPT, 200)
      Cue.NONE -> Unit
    }
    if (speakBack && ttsReady) {
      val text = outcomes.mapNotNull { it.speak }.joinToString(", ")
      if (text.isNotBlank()) tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "spike")
    }
  }

  private fun currentFix(): Fix? {
    val l = lastLocation ?: return null
    val ageMs = (SystemClock.elapsedRealtimeNanos() - l.elapsedRealtimeNanos) / 1_000_000
    return Fix(l.latitude, l.longitude, l.accuracy, ageMs)
  }

  private fun battery(): Int =
    (ctx.getSystemService(Context.BATTERY_SERVICE) as BatteryManager).getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)

  private fun describeInputs(): String {
    val am = ctx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    return am.getDevices(AudioManager.GET_DEVICES_INPUTS).joinToString("; ") { "type ${it.type} ${it.productName}" }
  }

  private fun describe(e: VoiceEvent): String = when (e) {
    VoiceEvent.NewPoint -> "NEW POINT"
    is VoiceEvent.SetField -> "${e.field.label}=${e.value}" + if (e.quality == Quality.FUZZY) " (fuzzy: heard \"${e.heard}\")" else ""
    VoiceEvent.Undo -> "UNDO"
    VoiceEvent.Repeat -> "REPEAT"
    VoiceEvent.Next -> "NEXT"
    VoiceEvent.Pause -> "PAUSE"
    VoiceEvent.Resume -> "RESUME"
    is VoiceEvent.Note -> "note: ${e.text}"
    is VoiceEvent.Unrecognized -> "? ${e.text} [${e.reason}]"
  }

  private fun bump() {
    version++
  }

  // ---- summary and export ----

  data class Stats(
    val minutes: Double,
    val utterances: Int,
    val records: Int,
    val values: Int,
    val markedWrong: Int,
    val confidentWrong: Int,
    val undo: Int,
    val rejected: Int,
    val orphanValues: Int,
    val silenceTimeouts: Int,
    val batteryUsed: Int,
    val fuzzyValues: Int,
    val badFixes: Int,
  )

  fun stats(): Stats {
    val vals = session.records.flatMap { it.values.values }
    val wrong = vals.filter { it.markedWrong }
    return Stats(
      minutes = ((if (phase == SpikePhase.RUNNING) System.currentTimeMillis() else endedAtMs) - startedAtMs) / 60000.0,
      utterances = lines.size,
      records = session.records.size,
      values = vals.size,
      markedWrong = wrong.size,
      confidentWrong = wrong.count { it.quality == Quality.EXACT && (it.engineConfidence < 0f || it.engineConfidence >= 0.7f) },
      undo = session.undoCount,
      rejected = lines.count { it.rejected },
      orphanValues = session.orphanValues,
      silenceTimeouts = loopStats.optInt("noMatchOrTimeout", 0),
      batteryUsed = if (batteryStart >= 0 && batteryEnd >= 0) batteryStart - batteryEnd else -1,
      fuzzyValues = vals.count { it.quality == Quality.FUZZY },
      badFixes = session.records.count { it.belowRequirement },
    )
  }

  fun summaryText(): String {
    val s = stats()
    val saidN = said.trim().toIntOrNull()
    val capture = if (saidN != null && saidN > 0) "%.0f%%".format(100.0 * s.values / saidN) else "n/a (enter how many you said)"
    return buildString {
      appendLine("Voice spike, ${SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US).format(Date(startedAtMs))}")
      appendLine("Mic: $micChoice. Wind: $windChoice. Read-back speech: $speakBack.")
      appendLine("Engine: $engineKind. Android ${Build.VERSION.SDK_INT}, ${Build.MANUFACTURER} ${Build.MODEL}.")
      appendLine("Minutes: %.1f. Battery used: %s%%.".format(s.minutes, if (s.batteryUsed < 0) "?" else s.batteryUsed.toString()))
      appendLine("Utterances heard: ${s.utterances}. Silence timeouts: ${s.silenceTimeouts}. Rejected: ${s.rejected}.")
      appendLine("Points: ${s.records} (bad GPS fix: ${s.badFixes}). Values stored: ${s.values} (fuzzy: ${s.fuzzyValues}).")
      appendLine("Values you marked wrong: ${s.markedWrong} (confident and wrong: ${s.confidentWrong}).")
      appendLine("Values you said: ${said.ifBlank { "?" }}. Captured: $capture.")
      appendLine("Undo said: ${s.undo}. Values with no point open: ${s.orphanValues}.")
      if (notes.isNotBlank()) appendLine("Notes: $notes")
    }
  }

  fun exportFile(): File {
    val root = JSONObject()
    root.put("summary", summaryText())
    root.put("device", "${Build.MANUFACTURER} ${Build.MODEL}, Android ${Build.VERSION.SDK_INT}")
    root.put("inputDevices", inputDevices)
    root.put("loop", loopStats)
    root.put("startedAtMs", startedAtMs)
    root.put("endedAtMs", endedAtMs)
    val recs = JSONArray()
    session.records.forEach { r ->
      val vals = JSONArray()
      r.values.values.forEach { v ->
        vals.put(
          JSONObject().put("field", v.field.key).put("heard", v.heard).put("value", v.value)
            .put("quality", v.quality.name).put("engineConfidence", v.engineConfidence.toDouble())
            .put("markedWrong", v.markedWrong),
        )
      }
      recs.put(
        JSONObject().put("number", r.number).put("atMs", r.startedAtMs)
          .put("lat", r.fix?.lat ?: JSONObject.NULL).put("lon", r.fix?.lon ?: JSONObject.NULL)
          .put("accuracyM", r.fix?.accuracyM?.toDouble() ?: JSONObject.NULL)
          .put("fixAgeMs", r.fix?.ageMs ?: JSONObject.NULL)
          .put("belowRequirement", r.belowRequirement).put("values", vals).put("notes", JSONArray(r.notes)),
      )
    }
    root.put("records", recs)
    val log = JSONArray()
    lines.reversed().forEach { l ->
      log.put(
        JSONObject().put("atMs", l.atMs).put("alternatives", JSONArray(l.alternatives))
          .put("confidences", JSONArray(l.confidences.map { it.toDouble() })).put("usedIndex", l.usedIndex)
          .put("parsed", l.parsed).put("rejected", l.rejected),
      )
    }
    root.put("utterances", log)
    val dir = File(ctx.cacheDir, "diagnostics").also { it.mkdirs() }
    val f = File(dir, "voice-spike-${SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date(startedAtMs))}.json")
    f.writeText(root.toString(2))
    return f
  }

  override fun onCleared() {
    stopSession()
    tts?.shutdown()
    super.onCleared()
  }
}
