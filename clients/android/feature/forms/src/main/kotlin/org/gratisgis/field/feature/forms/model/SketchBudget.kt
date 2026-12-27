// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * How big a sketch may be made on the phone, and in what form it is saved. The answer is one picture as a data URL
 * inside the record's answers, so it sits in one database row (Android reads a row through a window of about 2 MB) and
 * in every copy of the answers a draft, an edit or a send keeps. The limits are checked once, when the drawing is
 * finished, so nothing already stored can fail to read back. The web has no such limit: a bigger sketch that came from
 * the web is only ever read, never made smaller or dropped here.
 *
 * What is saved: with no picture behind it, a PNG (as the web saves it; JPEG has no see-through). With a picture behind
 * it, a PNG at full width if that fits, else a JPEG (a photo as PNG is several times larger), at 1024, 768, then 512
 * wide; if even that is too big the drawing is refused and stays open. A sketch from the web is only ever read until
 * someone presses Edit and draws: the drawing is then saved again from the picture the phone decoded, at 1024 wide at most.
 */
object SketchBudget {
  /** One sketch, as the characters of its data URL. */
  const val ONE_MAX = 300_000

  /** All inline pictures in one record together, repeats included. */
  const val RECORD_MAX = 600_000

  val WIDTHS = listOf(1024, 768, 512)

  /** Width over height of a sketch canvas: the author's value, 16 to 9 when missing or not a usable number, kept to 1 to 2 up to 4 to 1. */
  fun aspect(raw: Double?): Double = raw?.takeIf { it.isFinite() && it > 0.0 }?.coerceIn(0.5, 4.0) ?: (16.0 / 9.0)

  /**
   * One sketch's limit when the author set `maxBytes`. The server refuses an answer whose data URL is longer than
   * maxBytes / 0.75 (a data URL is about 4/3 the size of the bytes it holds), so the phone keeps to the same line while the
   * drawing is still open, and never exceeds its own limit.
   */
  fun oneMaxFor(maxBytes: Long?): Int =
    if (maxBytes == null || maxBytes <= 0L) ONE_MAX else minOf(ONE_MAX.toLong(), (maxBytes / 0.75).toLong()).toInt()

  /** The largest rectangle of a [bw] by [bh] picture that fits inside [w] by [h], centred: [left, top, width, height]. */
  fun fit(bw: Int, bh: Int, w: Int, h: Int): IntArray {
    if (bw <= 0 || bh <= 0 || w <= 0 || h <= 0) return intArrayOf(0, 0, w, h)
    val scale = minOf(w.toDouble() / bw, h.toDouble() / bh)
    val fw = (bw * scale).toInt().coerceAtLeast(1)
    val fh = (bh * scale).toInt().coerceAtLeast(1)
    return intArrayOf((w - fw) / 2, (h - fh) / 2, fw, fh)
  }

  /** The pen's width on a canvas [width] pixels wide: 4 on a canvas 1024 wide, scaled with it. */
  fun penWidth(width: Float): Float = 4f * width / 1024f

  sealed interface Outcome {
    /** [dataUrl] is saved; [width] and [jpeg] say how it was made. */
    data class Saved(val dataUrl: String, val width: Int, val jpeg: Boolean) : Outcome

    /** Even the smallest version is over one sketch's limit: draw it simpler or remove the picture behind it. */
    data object TooDetailed : Outcome

    /** It would fit alone, but this record already holds too many pictures. */
    data object RecordFull : Outcome

    /** The picture could not be made at all (an error, not a size): the strokes stay, and the person is told. */
    data object Failed : Outcome
  }

  /** Characters of every inline picture ("data:image/...") in [answers], at any depth. */
  fun inlinePictureChars(answers: JsonElement?): Int = when (answers) {
    is JsonPrimitive -> if (answers.isString && answers.content.startsWith("data:image/")) answers.content.length else 0
    is JsonObject -> answers.values.sumOf { inlinePictureChars(it) }
    is JsonArray -> answers.sumOf { inlinePictureChars(it) }
    else -> 0
  }

  /**
   * Choose what to save. [otherChars] is what the rest of the record already holds in inline pictures (not counting the
   * sketch being replaced). [encode] makes the data URL at a width, as PNG or JPEG; it is called smallest-cost first and
   * stops at the first that fits.
   */
  fun export(hasBackground: Boolean, otherChars: Int, oneMax: Int = ONE_MAX, recordMax: Int = RECORD_MAX, encode: (width: Int, jpeg: Boolean) -> String): Outcome {
    val room = minOf(oneMax, recordMax - otherChars)
    val tries = buildList {
      add(WIDTHS.first() to false)
      if (hasBackground) WIDTHS.forEach { add(it to true) } else WIDTHS.drop(1).forEach { add(it to false) }
    }
    var smallest = Int.MAX_VALUE
    for ((width, jpeg) in tries) {
      val url = encode(width, jpeg)
      if (url.length <= room) return Outcome.Saved(url, width, jpeg)
      smallest = minOf(smallest, url.length)
    }
    return if (smallest > oneMax) Outcome.TooDetailed else Outcome.RecordFull
  }
}
