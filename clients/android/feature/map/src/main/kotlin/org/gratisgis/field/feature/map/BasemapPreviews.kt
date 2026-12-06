// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.maplibre.android.camera.CameraPosition
import org.maplibre.android.geometry.LatLng
import org.maplibre.android.maps.Style
import org.maplibre.android.snapshotter.MapSnapshotter
import kotlin.coroutines.resume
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
 * The small picture on a basemap's card in the layers sheet, over where the map is looking: one
 * raster tile for a tile-template basemap, or a small MapLibre render for a vector style. Either is
 * kept on disk, so it still shows with no signal; one never fetched gets a plain placeholder.
 */
class BasemapPreviews(
  private val dir: File,
  private val client: OkHttpClient = OkHttpClient.Builder()
    .callTimeout(10, TimeUnit.SECONDS)
    .build(),
) {

  /**
   * The picture for [basemap] over ([lat], [lon]), or null when it cannot be had and was never kept.
   * A raster tile basemap is one tile fetched directly; a vector style is rendered small by MapLibre
   * itself, which reads from the same tile cache the map uses.
   */
  suspend fun load(context: Context, basemap: OnlineBasemap, lat: Double, lon: Double): ImageBitmap? {
    if (basemap.tileUrl.isNullOrBlank() && !basemap.styleUrl.isNullOrBlank()) return renderStyle(context, basemap.styleUrl, lat, lon)
    return loadTile(basemap, lat, lon)
  }

  private suspend fun renderStyle(context: Context, styleUrl: String, lat: Double, lon: Double): ImageBitmap? {
    val file = File(dir, "${digest(styleUrl)}.png")
    withContext(Dispatchers.IO) { if (file.exists()) runCatching { decode(file.readBytes()) }.getOrNull() else null }?.let { return it }
    // One at a time: each render builds its own GL context, and a sheet of cards would start them all at once.
    val bitmap = snapshotLock.withLock { withContext(Dispatchers.Main) { snapshot(context.applicationContext, styleUrl, lat, lon) } } ?: return null
    withContext(Dispatchers.IO) {
      runCatching {
        dir.mkdirs()
        file.outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
      }
    }
    return bitmap.asImageBitmap()
  }

  /** MapLibre's snapshotter needs the main thread; it calls back once the style and its tiles have drawn. */
  private suspend fun snapshot(context: Context, styleUrl: String, lat: Double, lon: Double): Bitmap? =
    withTimeoutOrNull(SNAPSHOT_TIMEOUT_MS) {
      suspendCancellableCoroutine { cont ->
        val options = MapSnapshotter.Options(SNAP_WIDTH, SNAP_HEIGHT)
          .withStyleBuilder(Style.Builder().fromUri(styleUrl))
          .withCameraPosition(CameraPosition.Builder().target(LatLng(lat, lon)).zoom(ZOOM.toDouble()).build())
          .withPixelRatio(1f)
          .withLogo(false)
        val snapshotter = MapSnapshotter(context, options)
        cont.invokeOnCancellation { snapshotter.cancel() }
        snapshotter.start(
          { snap ->
            if (cont.isActive) cont.resume(snap.bitmap)
            snapshotter.cancel()
          },
          { _ ->
            if (cont.isActive) cont.resume(null)
            snapshotter.cancel()
          },
        )
      }
    }

  private suspend fun loadTile(basemap: OnlineBasemap, lat: Double, lon: Double): ImageBitmap? = withContext(Dispatchers.IO) {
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

  private val snapshotLock = Mutex()

  private fun decode(bytes: ByteArray): ImageBitmap? =
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.let { b: Bitmap -> b.asImageBitmap() }

  private fun digest(text: String): String =
    MessageDigest.getInstance("SHA-256").digest(text.toByteArray()).joinToString("") { "%02x".format(it) }.take(24)

  companion object {
    /** Far enough in to read as a map (roads, water, land use), near enough that every basemap has the tile. */
    const val ZOOM = 9

    private const val SNAP_WIDTH = 320
    private const val SNAP_HEIGHT = 176
    private const val SNAPSHOT_TIMEOUT_MS = 20_000L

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
