// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import kotlin.math.PI
import kotlin.math.ln
import kotlin.math.pow
import kotlin.math.tan

/**
 * The small picture on a basemap's card in the layers sheet: one raster tile of that basemap over
 * where the map is looking, fetched once and kept on disk so it still shows with no signal.
 * A basemap that is a vector style has no single tile to show; it gets no picture here and the
 * card draws a plain placeholder.
 */
class BasemapPreviews(
  private val dir: File,
  private val client: OkHttpClient = OkHttpClient.Builder()
    .callTimeout(10, TimeUnit.SECONDS)
    .build(),
) {

  /** The picture for [basemap] over ([lat], [lon]), or null when it has none (or cannot be fetched and was never kept). */
  suspend fun load(basemap: OnlineBasemap, lat: Double, lon: Double): ImageBitmap? = withContext(Dispatchers.IO) {
    val url = tileUrl(basemap.tileUrl, lat, lon, ZOOM) ?: return@withContext null
    val file = File(dir, "${digest(basemap.tileUrl.orEmpty())}.tile")
    // A kept picture is not tied to the place: any tile says what the basemap looks like.
    if (file.exists()) runCatching { decode(file.readBytes()) }.getOrNull()?.let { return@withContext it }
    val bytes = runCatching {
      client.newCall(Request.Builder().url(url).header("User-Agent", "GratisGIS-Field").build()).execute().use { r ->
        if (r.isSuccessful) r.body?.bytes() else null
      }
    }.getOrNull() ?: return@withContext null
    val image = decode(bytes) ?: return@withContext null
    runCatching {
      dir.mkdirs()
      file.writeBytes(bytes)
    }
    image
  }

  private fun decode(bytes: ByteArray): ImageBitmap? =
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.let { b: Bitmap -> b.asImageBitmap() }

  private fun digest(text: String): String =
    MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }.take(24)

  companion object {
    /** Far enough in to read as a map (roads, water, land use), near enough that every basemap has the tile. */
    const val ZOOM = 9

    /**
     * The tile URL for [template] (`{z}/{x}/{y}`, with `{s}` and `{r}` tolerated) over a place, or
     * null for no template or one that is not a raster tile URL.
     */
    fun tileUrl(template: String?, lat: Double, lon: Double, zoom: Int): String? {
      if (template.isNullOrBlank() || !template.contains("{z}") || !template.contains("{x}")) return null
      val n = 2.0.pow(zoom)
      val x = (((lon + 180.0) / 360.0 * n).toInt()).coerceIn(0, n.toInt() - 1)
      val latRad = lat.coerceIn(-85.0, 85.0) * PI / 180.0
      val y = ((1.0 - ln(tan(latRad) + 1.0 / kotlin.math.cos(latRad)) / PI) / 2.0 * n).toInt().coerceIn(0, n.toInt() - 1)
      return template
        .replace("{z}", zoom.toString())
        .replace("{x}", x.toString())
        .replace("{y}", y.toString())
        .replace("{-y}", (n.toInt() - 1 - y).toString())
        .replace("{s}", "a")
        .replace("{r}", "")
    }
  }
}
