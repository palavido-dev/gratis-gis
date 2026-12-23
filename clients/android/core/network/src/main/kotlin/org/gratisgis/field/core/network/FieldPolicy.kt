// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import kotlinx.serialization.Serializable

/** What `GET /api/portal-info` says in `fieldPolicy`: the words the portal's operator set. */
@Serializable
data class FieldPolicyWire(val voice: String? = null, val trackLogs: String? = null)

/** How far voice capture may go. Ordered from most to least allowed, so the stricter of two is the larger. */
enum class VoiceMode(val word: String) {
  ON("on"),
  ON_DEVICE("on_device"),
  OFF("off"),
  ;

  companion object {
    /** The mode for a word, or null when it is not one of ours. */
    fun fromWord(word: String?): VoiceMode? = entries.firstOrNull { it.word == word?.trim()?.lowercase() }
  }
}

/**
 * What this phone may do with the microphone and with track logs: the portal's setting, made stricter (never looser)
 * by the organization's managed configuration. The same rules, words and defaults are on iOS.
 *
 * - A portal that does not send the setting keeps today's behaviour: everything on.
 * - A word this app does not know, from a newer portal, is read as the strictest choice, so an app never does more than
 *   its portal meant.
 */
data class FieldPolicy(val voice: VoiceMode = VoiceMode.ON, val trackLogs: Boolean = true) {

  /** True when speech may be used at all. */
  val voiceAllowed: Boolean get() = voice != VoiceMode.OFF

  /** True when recognition may only run on the phone itself. */
  val voiceOnDeviceOnly: Boolean get() = voice == VoiceMode.ON_DEVICE

  /** Both limits applied: the stricter voice mode, and track logs only when both allow them. */
  fun stricterThan(other: FieldPolicy): FieldPolicy =
    FieldPolicy(
      voice = if (voice.ordinal >= other.voice.ordinal) voice else other.voice,
      trackLogs = trackLogs && other.trackLogs,
    )

  companion object {
    val DEFAULT = FieldPolicy()

    /** What the portal said. Null (an older portal) means today's behaviour. */
    fun fromPortal(wire: FieldPolicyWire?): FieldPolicy {
      if (wire == null) return DEFAULT
      val voice = if (wire.voice == null) VoiceMode.ON else VoiceMode.fromWord(wire.voice) ?: VoiceMode.OFF
      val tracks = when (wire.trackLogs?.trim()?.lowercase()) {
        null, "on" -> true
        else -> false
      }
      return FieldPolicy(voice, tracks)
    }

    /**
     * The organization's managed configuration, as limits. A word that is not understood is read as the strictest
     * choice, because the person who wrote it meant to limit something.
     */
    fun fromManaged(voice: String?, trackLogs: String?): FieldPolicy =
      FieldPolicy(
        voice = if (voice.isNullOrBlank()) VoiceMode.ON else VoiceMode.fromWord(voice) ?: VoiceMode.OFF,
        trackLogs = when (trackLogs?.trim()?.lowercase()) {
          null, "", "on", "true" -> true
          else -> false
        },
      )
  }
}
