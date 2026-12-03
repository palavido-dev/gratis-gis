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
  fun decode(luma: ByteArray, width: Int, height: Int, formats: Set<BarcodeFormat>? = null): String? {
    if (width <= 0 || height <= 0 || luma.size < width * height) return null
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
