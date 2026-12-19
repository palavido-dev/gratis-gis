// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.voicespike

// THROWAWAY SPIKE. The session state machine: events in, records out. No Android types, so it is unit tested.

data class Fix(val lat: Double, val lon: Double, val accuracyM: Float, val ageMs: Long)

data class ValueEntry(
  val field: SpikeField,
  val heard: String,
  val value: String,
  val quality: Quality,
  val engineConfidence: Float,
  var markedWrong: Boolean = false,
)

data class VoiceRecord(
  val number: Int,
  val fix: Fix?,
  val belowRequirement: Boolean,
  val startedAtMs: Long,
  val values: LinkedHashMap<String, ValueEntry> = LinkedHashMap(),
  val notes: MutableList<String> = mutableListOf(),
  /** Undo history: the field key and what it held before (null = it was empty). */
  val history: MutableList<Pair<String, ValueEntry?>> = mutableListOf(),
)

/** What the session wants the phone to do after an event, so the UI never guesses. */
enum class Cue { POINT, VALUE, VALUE_FUZZY, UNDO, REJECTED, BAD_FIX, PAUSED, RESUMED, NONE }

data class Outcome(val cue: Cue, val speak: String?)

class VoiceSession(private val requiredAccuracyM: Float = 10f) {
  val records = mutableListOf<VoiceRecord>()
  var current: VoiceRecord? = null
    private set
  var paused = false
    private set

  var undoCount = 0
    private set
  var orphanValues = 0
    private set
  var rejectedCount = 0
    private set

  fun apply(event: VoiceEvent, fix: Fix?, confidence: Float, nowMs: Long): Outcome {
    if (paused && event !is VoiceEvent.Resume) return Outcome(Cue.NONE, null)
    return when (event) {
      VoiceEvent.NewPoint -> {
        val bad = fix == null || fix.accuracyM > requiredAccuracyM
        val r = VoiceRecord(records.size + 1, fix, bad, nowMs)
        records += r
        current = r
        Outcome(if (bad) Cue.BAD_FIX else Cue.POINT, "point ${r.number}")
      }
      is VoiceEvent.SetField -> {
        val r = current
        if (r == null) {
          orphanValues++
          Outcome(Cue.REJECTED, "${event.field.label} not saved, say point first")
        } else {
          r.history += event.field.key to r.values[event.field.key]
          r.values[event.field.key] = ValueEntry(event.field, event.heard, event.value, event.quality, confidence)
          Outcome(
            if (event.quality == Quality.FUZZY) Cue.VALUE_FUZZY else Cue.VALUE,
            "${event.field.label} ${event.value}",
          )
        }
      }
      VoiceEvent.Undo -> {
        undoCount++
        val r = current
        if (r == null) {
          Outcome(Cue.REJECTED, "nothing to undo")
        } else if (r.history.isEmpty()) {
          records.remove(r)
          current = null
          Outcome(Cue.UNDO, "point removed")
        } else {
          val (key, before) = r.history.removeAt(r.history.size - 1)
          if (before == null) r.values.remove(key) else r.values[key] = before
          Outcome(Cue.UNDO, "undone")
        }
      }
      VoiceEvent.Repeat -> Outcome(Cue.NONE, readBack())
      VoiceEvent.Next -> {
        current = null
        Outcome(Cue.NONE, null)
      }
      VoiceEvent.Pause -> { paused = true; Outcome(Cue.PAUSED, "paused") }
      VoiceEvent.Resume -> { paused = false; Outcome(Cue.RESUMED, "listening") }
      is VoiceEvent.Note -> {
        if (current == null) {
          Outcome(Cue.REJECTED, "note not saved, say point first")
        } else {
          if (event.text.isNotBlank()) current?.notes?.add(event.text)
          Outcome(Cue.VALUE, if (event.text.isBlank()) "go ahead" else "note saved")
        }
      }
      is VoiceEvent.Unrecognized -> {
        rejectedCount++
        Outcome(Cue.REJECTED, "not understood, ${event.text.split(" ").take(5).joinToString(" ")}, say it again")
      }
    }
  }

  fun readBack(): String {
    val r = current ?: records.lastOrNull() ?: return "no points yet"
    val parts = r.values.values.joinToString(", ") { "${it.field.label} ${it.value}" }
    return "point ${r.number}" + if (parts.isEmpty()) "" else ", $parts"
  }
}
