// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import org.gratisgis.field.core.network.PortalClient
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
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

  /** The tiles' layer of label points, one per line and polygon (tile setting `labelPoints`), and the mark on the shapes it stands for. */
  const val LABELS_LAYER = "labels"
  const val LABEL_POINT_PROP = "_label_point"

  /**
   * The tile URL template of one sublayer: `GET /api/items/{id}/layers/{key}/tile/{z}/{x}/{y}.mvt`.
   * The ids are percent-encoded; the `{z}` `{x}` `{y}` placeholders are
   * left for MapLibre to fill in.
   */
  fun tileUrl(apiBaseUrl: String, dataLayerId: String, layerKey: String): String =
    "${apiBaseUrl.trimEnd('/')}/items/${encode(dataLayerId)}/layers/${encode(layerKey)}/tile/{z}/{x}/{y}.mvt"

  /**
   * The portal's map fonts as a MapLibre `glyphs` template. The fonts are static files of the web app, on the
   * same address as the API without its `/api` tail (the PWA's offline basemap reads them there too).
   */
  fun glyphsUrl(apiBaseUrl: String): String =
    apiBaseUrl.trim().trimEnd('/').removeSuffix("/api") + "/basemap/fonts/{fontstack}/{range}.pbf"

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

  /** Whether [url] is under the portal's API (one rule, shared with the network client). */
  fun isApiUrl(apiBaseUrl: String, url: String): Boolean = PortalClient.isApiUrl(apiBaseUrl, url)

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

  @Volatile
  private var refreshedToken: (suspend (rejected: String) -> String?)? = null

  private val lock = Any()
  private var installed = false

  /**
   * Point the tile requests at the portal's API ([apiBaseUrl]) with the
   * session behind [accessToken]. Both are asked each time, so a portal
   * reconnected after sign-in is followed. Call before the first
   * `MapView` is made; later calls only update the two lambdas.
   */
  fun use(
    apiBaseUrl: () -> String?,
    accessToken: suspend () -> String?,
    refreshAccessToken: suspend (rejected: String) -> String? = { null },
  ) {
    apiBase = apiBaseUrl
    token = accessToken
    refreshedToken = refreshAccessToken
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

  /**
   * [request] with the Bearer header, when it is for the portal's API (and only then); otherwise as it was.
   * The one place that decides which hosts see the token.
   */
  internal fun signed(request: okhttp3.Request, apiBaseUrl: String?, bearer: String?): okhttp3.Request =
    if (apiBaseUrl == null || bearer == null || !OnlineLayers.isApiUrl(apiBaseUrl, request.url.toString())) request
    else request.newBuilder().header("Authorization", "Bearer $bearer").build()

  private fun intercept(chain: okhttp3.Interceptor.Chain): okhttp3.Response {
    val request = chain.request()
    val base = apiBase?.invoke()
    val provider = token
    if (base == null || provider == null || !OnlineLayers.isApiUrl(base, request.url.toString())) return chain.proceed(request)
    // OkHttp calls this on its own worker thread, where waiting is fine.
    val bearer = runCatching { kotlinx.coroutines.runBlocking { provider() } }.getOrNull()
      ?: return chain.proceed(request)
    val response = chain.proceed(signed(request, base, bearer))
    // An expired token that was not caught in time: refresh once and ask again, so the tile does
    // not stay blank until the next pan.
    val refresh = refreshedToken
    if (response.code != 401 || refresh == null) return response
    val fresh = runCatching { kotlinx.coroutines.runBlocking { refresh(bearer) } }.getOrNull()
    if (fresh == null || fresh == bearer) return response
    response.close()
    return chain.proceed(signed(request, base, fresh))
  }

}
