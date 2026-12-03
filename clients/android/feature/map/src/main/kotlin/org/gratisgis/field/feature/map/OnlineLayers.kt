// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import java.net.URI
import java.net.URLEncoder

/**
 * Drawing a collection that is not on the device (#990): its layers
 * come from the portal's per-layer vector tile route instead of from
 * Room. The rules for that live here, as plain functions, so JVM tests
 * cover them.
 */
object OnlineLayers {

  /** The layer inside each tile that carries the features (portal-api's MVT writer). */
  const val SOURCE_LAYER = "features"

  /**
   * The tile URL template of one sublayer: `GET /api/items/{id}/layers/{key}/tile/{z}/{x}/{y}.mvt`.
   * The ids are percent-encoded; the `{z}` `{x}` `{y}` placeholders are
   * left for MapLibre to fill in.
   */
  fun tileUrl(apiBaseUrl: String, dataLayerId: String, layerKey: String): String =
    "${apiBaseUrl.trimEnd('/')}/items/${encode(dataLayerId)}/layers/${encode(layerKey)}/tile/{z}/{x}/{y}.mvt"

  /** The geometry sublayers of a v3 data layer item (its `data`), as the map's layer type. */
  fun sublayers(dataLayerId: String, data: JsonObject?): List<LocalLayer> {
    if (data == null || (data["version"] as? JsonPrimitive)?.intOrNull != 3) return emptyList()
    return (data["layers"] as? JsonArray).orEmpty().mapNotNull { el ->
      val o = el as? JsonObject ?: return@mapNotNull null
      val key = (o["id"] as? JsonPrimitive)?.contentOrNull ?: return@mapNotNull null
      LocalLayer(
        dataLayerId = dataLayerId,
        layerKey = key,
        label = (o["label"] as? JsonPrimitive)?.contentOrNull ?: key,
        geometryType = (o["geometryType"] as? JsonPrimitive)?.contentOrNull,
      )
    }
  }

  /** A sublayer's stored extent `[west, south, east, north]`, when its item records one. */
  fun sublayerBounds(data: JsonObject?, layerKey: String): List<Double>? {
    val sub = (data?.get("layers") as? JsonArray).orEmpty()
      .firstOrNull { ((it as? JsonObject)?.get("id") as? JsonPrimitive)?.contentOrNull == layerKey } as? JsonObject
    val box = (sub?.get("bbox") as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.doubleOrNull }
    return box?.takeIf { it.size == 4 }
  }

  /** The smallest box holding every box in [boxes], or null for none. */
  fun union(boxes: List<List<Double>>): List<Double>? {
    val valid = boxes.filter { it.size == 4 }
    if (valid.isEmpty()) return null
    return listOf(valid.minOf { it[0] }, valid.minOf { it[1] }, valid.maxOf { it[2] }, valid.maxOf { it[3] })
  }

  /**
   * Whether [url] is under the portal's API: same scheme, host and port,
   * and a path equal to the API path or below it. A string prefix would
   * also match `https://host/api-other/`, which is not the API.
   */
  fun isApiUrl(apiBaseUrl: String, url: String): Boolean {
    val base = runCatching { URI(apiBaseUrl.trimEnd('/')) }.getOrNull() ?: return false
    val u = runCatching { URI(url) }.getOrNull() ?: return false
    fun port(x: URI) = if (x.port != -1) x.port else if (x.scheme.equals("https", true)) 443 else 80
    if (!base.scheme.equals(u.scheme, ignoreCase = true) || !base.host.equals(u.host, ignoreCase = true)) return false
    if (port(base) != port(u)) return false
    val basePath = base.rawPath.orEmpty().trimEnd('/')
    val path = u.rawPath.orEmpty()
    return path == basePath || path.startsWith("$basePath/")
  }

  private fun encode(part: String): String = URLEncoder.encode(part, "UTF-8").replace("+", "%20")
}

/**
 * Sign-in for the portal's tile requests. MapLibre fetches tiles with
 * its own HTTP client, which knows nothing about the session, so a
 * client with one interceptor replaces it: requests to the portal's
 * API get the current access token as a Bearer header, and nothing else
 * (a basemap tile server, a presigned URL) ever sees the token.
 */
object MapTileAuth {

  @Volatile
  private var apiBase: (() -> String?)? = null

  @Volatile
  private var token: (suspend () -> String?)? = null

  private val lock = Any()
  private var installed = false

  /**
   * Point the tile requests at the portal's API ([apiBaseUrl]) with the
   * session behind [accessToken]. Both are asked each time, so a portal
   * reconnected after sign-in is followed. Call before the first
   * `MapView` is made; later calls only update the two lambdas.
   */
  fun use(apiBaseUrl: () -> String?, accessToken: suspend () -> String?) {
    apiBase = apiBaseUrl
    token = accessToken
    synchronized(lock) {
      if (installed) return
      installed = true
      org.maplibre.android.module.http.HttpRequestUtil.setOkHttpClient(
        okhttp3.OkHttpClient.Builder()
          // MapLibre's own client allows 20 at once per host; a plain one allows 5, which slows a tiled basemap.
          .dispatcher(okhttp3.Dispatcher().apply { maxRequestsPerHost = 20 })
          .addInterceptor { chain -> intercept(chain) }
          .build(),
      )
    }
  }

  private fun intercept(chain: okhttp3.Interceptor.Chain): okhttp3.Response {
    val request = chain.request()
    val base = apiBase?.invoke()
    val provider = token
    if (base == null || provider == null || !OnlineLayers.isApiUrl(base, request.url.toString())) return chain.proceed(request)
    // OkHttp calls this on its own worker thread, where waiting is fine.
    val bearer = runCatching { kotlinx.coroutines.runBlocking { provider() } }.getOrNull()
      ?: return chain.proceed(request)
    return chain.proceed(request.newBuilder().header("Authorization", "Bearer $bearer").build())
  }

}
