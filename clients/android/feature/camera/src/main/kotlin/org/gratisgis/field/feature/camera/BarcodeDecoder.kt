// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.NotFoundException
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer

/**
 * Reads a barcode out of a camera frame with ZXing's open decoder (no
 * Google Play Services, decision in the Android briefs). Pure: a frame
 * in, the text or null out, so it is unit tested on the JVM.
 */
object BarcodeDecoder {

  /** The form schema's format names to ZXing's. Unknown names are ignored. */
  fun formatsOf(names: List<String>?): Set<BarcodeFormat>? {
    val formats = names.orEmpty().mapNotNull { FORMAT_BY_NAME[it.lowercase()] }.toSet()
    return formats.ifEmpty { null }
  }

  /**
   * Decode [luma], a [width] x [height] brightness plane (the Y plane of
   * a YUV frame, rows packed with no padding). [formats] limits what is
   * accepted; null accepts every format ZXing reads.
   */
  fun decode(luma: ByteArray, width: Int, height: Int, formats: Set<BarcodeFormat>? = null, rotationDegrees: Int = 0): String? {
    if (width <= 0 || height <= 0 || luma.size < width * height) return null
    // ZXing reads a line code only along the rows it is given, and its
    // YUV source cannot rotate, so turn the frame upright first (the
    // camera delivers it sideways in portrait). A code held the other
    // way round is tried too.
    val turns = ((rotationDegrees % 360) + 360) % 360 / 90
    val upright = rotate(luma, width, height, turns)
    readOnce(upright.first, upright.second, upright.third, formats)?.let { return it }
    val sideways = rotate(luma, width, height, (turns + 1) % 4)
    return readOnce(sideways.first, sideways.second, sideways.third, formats)
  }

  /** [luma] turned clockwise by [quarterTurns] quarter turns: the plane and its new width and height. */
  internal fun rotate(luma: ByteArray, width: Int, height: Int, quarterTurns: Int): Triple<ByteArray, Int, Int> {
    return when (quarterTurns and 3) {
      0 -> Triple(luma, width, height)
      1 -> {
        val out = ByteArray(width * height)
        for (y in 0 until height) for (x in 0 until width) out[x * height + (height - 1 - y)] = luma[y * width + x]
        Triple(out, height, width)
      }
      2 -> {
        val out = ByteArray(width * height)
        for (i in 0 until width * height) out[width * height - 1 - i] = luma[i]
        Triple(out, width, height)
      }
      else -> {
        val out = ByteArray(width * height)
        for (y in 0 until height) for (x in 0 until width) out[(width - 1 - x) * height + y] = luma[y * width + x]
        Triple(out, height, width)
      }
    }
  }

  private fun readOnce(luma: ByteArray, width: Int, height: Int, formats: Set<BarcodeFormat>?): String? {
    val reader = MultiFormatReader()
    val hints = mutableMapOf<DecodeHintType, Any>(DecodeHintType.TRY_HARDER to true)
    if (formats != null) hints[DecodeHintType.POSSIBLE_FORMATS] = formats.toList()
    reader.setHints(hints)
    val source = PlanarYUVLuminanceSource(luma, width, height, 0, 0, width, height, false)
    return try {
      reader.decodeWithState(BinaryBitmap(HybridBinarizer(source))).text
    } catch (e: NotFoundException) {
      null
    } finally {
      reader.reset()
    }
  }

  private val FORMAT_BY_NAME = mapOf(
    "qr" to BarcodeFormat.QR_CODE,
    "aztec" to BarcodeFormat.AZTEC,
    "code128" to BarcodeFormat.CODE_128,
    "code39" to BarcodeFormat.CODE_39,
    "code93" to BarcodeFormat.CODE_93,
    "codabar" to BarcodeFormat.CODABAR,
    "datamatrix" to BarcodeFormat.DATA_MATRIX,
    "ean13" to BarcodeFormat.EAN_13,
    "ean8" to BarcodeFormat.EAN_8,
    "itf" to BarcodeFormat.ITF,
    "pdf417" to BarcodeFormat.PDF_417,
    "upca" to BarcodeFormat.UPC_A,
    "upce" to BarcodeFormat.UPC_E,
  )
}
