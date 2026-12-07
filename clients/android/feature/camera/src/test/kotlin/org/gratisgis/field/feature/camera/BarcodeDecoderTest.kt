// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import com.google.zxing.BarcodeFormat
import com.google.zxing.MultiFormatWriter
import com.google.zxing.common.BitMatrix
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BarcodeDecoderTest {

  /** A code as the brightness plane of a camera frame: dark modules 0, light 255, with a quiet margin. */
  private fun frame(text: String, format: BarcodeFormat, size: Int, height: Int = size): Triple<ByteArray, Int, Int> {
    val matrix: BitMatrix = MultiFormatWriter().encode(text, format, size, height)
    val luma = ByteArray(matrix.width * matrix.height)
    for (y in 0 until matrix.height) for (x in 0 until matrix.width) {
      luma[y * matrix.width + x] = if (matrix.get(x, y)) 0 else 255.toByte()
    }
    return Triple(luma, matrix.width, matrix.height)
  }

  @Test
  fun readsAQrCode() {
    val (luma, w, h) = frame("ASSET-4471", BarcodeFormat.QR_CODE, 300)
    assertEquals("ASSET-4471", BarcodeDecoder.decode(luma, w, h))
  }

  @Test
  fun readsACode128() {
    val (luma, w, h) = frame("GIS-0042", BarcodeFormat.CODE_128, 400, 120)
    assertEquals("GIS-0042", BarcodeDecoder.decode(luma, w, h))
  }

  @Test
  fun readsACode128TheCameraDeliveredSideways() {
    // A phone held upright over a label: the sensor frame has the bars running along its rows' columns.
    val (luma, w, h) = frame("GIS-0042", BarcodeFormat.CODE_128, 400, 120)
    val (turned, tw, th) = BarcodeDecoder.rotate(luma, w, h, 1)
    // Told how the frame is turned, it reads at once.
    assertEquals("GIS-0042", BarcodeDecoder.decode(turned, tw, th, rotationDegrees = 270))
    // Not told, it still tries the other way round.
    assertEquals("GIS-0042", BarcodeDecoder.decode(turned, tw, th))
    // A vertical code is never read from the rows as they are.
    assertEquals("GIS-0042", BarcodeDecoder.decode(turned, tw, th, setOf(BarcodeFormat.CODE_128), 90))
  }

  @Test
  fun rotatingFourQuarterTurnsGivesTheFrameBack() {
    val luma = ByteArray(6) { it.toByte() }
    var t = Triple(luma, 3, 2)
    repeat(4) { t = BarcodeDecoder.rotate(t.first, t.second, t.third, 1) }
    assertEquals(luma.toList(), t.first.toList())
    assertEquals(3, t.second)
  }

  @Test
  fun aFormatLimitIsHonoured() {
    val (luma, w, h) = frame("ASSET-4471", BarcodeFormat.QR_CODE, 300)
    assertEquals("ASSET-4471", BarcodeDecoder.decode(luma, w, h, setOf(BarcodeFormat.QR_CODE)))
    assertNull(BarcodeDecoder.decode(luma, w, h, setOf(BarcodeFormat.CODE_128)))
  }

  @Test
  fun aBlankFrameReadsNothing() {
    assertNull(BarcodeDecoder.decode(ByteArray(100 * 100) { 128.toByte() }, 100, 100))
  }

  @Test
  fun aTooSmallBufferReadsNothingInsteadOfThrowing() {
    assertNull(BarcodeDecoder.decode(ByteArray(10), 100, 100))
    assertNull(BarcodeDecoder.decode(ByteArray(10), 0, 0))
  }

  @Test
  fun formSchemaNamesMapToZxingFormats() {
    assertEquals(setOf(BarcodeFormat.QR_CODE, BarcodeFormat.EAN_13), BarcodeDecoder.formatsOf(listOf("qr", "ean13", "bogus")))
    assertNull(BarcodeDecoder.formatsOf(null))
    assertNull(BarcodeDecoder.formatsOf(listOf("bogus")))
    assertTrue(BarcodeDecoder.formatsOf(listOf("UPCA"))!!.contains(BarcodeFormat.UPC_A))
  }
}
