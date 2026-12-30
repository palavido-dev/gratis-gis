// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.testing

import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockRequestHandleScope
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.HttpResponseData
import io.ktor.client.request.forms.FormDataContent
import io.ktor.http.formUrlEncode
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList

/**
 * One recorded portal, served from memory. No network, no sockets: the
 * app's real [org.gratisgis.field.core.network.PortalClient] and
 * [org.gratisgis.field.feature.auth.AuthSession] run against
 * [engine] and cannot tell the difference.
 *
 * Contents (JSON under `src/main/resources/fixtures/`, shapes taken
 * from portal-api, see core/testing/README.md): portal info and OIDC
 * discovery, one `data_collection` over one map and one v3 data layer
 * with a point, a line and a polygon sublayer (one feature each), one
 * bound form (text, integer, single choice, date, photo), one offline
 * area with a small PMTiles package, layer delta cursors, the feature
 * insert route, and the presign, upload and attachment routes.
 *
 * Every request is recorded in [requests] so a test can assert on
 * order and headers (for instance that the presigned PUT carries no
 * Authorization header).
 */
class FixturePortal(val baseUrl: String = DEFAULT_BASE) {

  /** One request the fixture served or refused. */
  data class Recorded(
    val method: String,
    val path: String,
    val query: String,
    val authorization: String?,
    val body: String?,
    /** The `x-data-collection-id` header, which the server's own-edit window reads. */
    val dataCollectionId: String? = null,
  )

  private class Failure(val method: String?, val pathContains: String, val status: Int, var remaining: Int, val code: String? = null, val html: Boolean = false)
  private class Conflict(val globalId: String, val currentJson: String, var remaining: Int)

  private val log = CopyOnWriteArrayList<Recorded>()
  private val failures = CopyOnWriteArrayList<Failure>()
  private val conflicts = CopyOnWriteArrayList<Conflict>()
  private val liveFeatures = java.util.concurrent.ConcurrentHashMap<String, String>()
  private val json = Json { ignoreUnknownKeys = true }
  private val jsonHeaders = headersOf(HttpHeaders.ContentType, "application/json")
  private var uploads = 0

  /** How many attachments every feature reports having already (the list endpoint). */
  @Volatile var existingAttachments = 0

  /** Everything the portal has been asked for since [reset]. */
  val requests: List<Recorded> get() = log.toList()

  /** When true the catalogue also lists the form-only collection ([Ids.FORM_COLLECTION]): no map, one table. */
  @Volatile
  var formFirstCollection: Boolean = false

  /** Pick list items the portal serves, by item id: the `data` JSON of each. Cleared by [reset]. */
  val pickLists: MutableMap<String, String> = java.util.concurrent.ConcurrentHashMap()

  /**
   * What a layer's whole read answers, by layer key and `cursor` (null on the first page): the page's GeoJSON, or null for the
   * fixture's own. It may throw to cut the read off. Cleared by [reset].
   */
  @Volatile var geojsonOverride: ((layerKey: String, cursor: String?) -> String?)? = null

  /**
   * What a layer's change read answers, by layer key, `since` and whether the request asked for the access fingerprint
   * (`access=fingerprint`): the whole body, or null for the fixture's own. `since=0` with a limit of 1 is the head read. Cleared by [reset].
   */
  @Volatile var deltaOverride: ((layerKey: String, since: Long, access: Boolean) -> String?)? = null

  /** While true every request fails like a dead connection (airplane mode). */
  @Volatile
  var networkDown: Boolean = false

  /** Who the token endpoint says signed in: a test sets another subject to sign in as a different person. */
  @Volatile
  var tokenSubject: String = FixtureTokens.SUBJECT

  /** The Keycloak realm URL the portal-info document advertises. */
  val issuer: String get() = "$baseUrl/auth/realms/gratis-gis"

  /** The title of the fixture collection, as the app lists it. */
  val collectionTitle: String = "Fixture field survey"

  /** `GET /api/portal-info` body, as the app caches it in its settings. */
  fun portalInfoJson(): String = resource("portal-info.json").replace("{{BASE}}", baseUrl)

  /** The ids the fixture uses, for tests that open one directly. */
  object Ids {
    const val COLLECTION = "00000000-0000-4000-8000-0000000000c1"
    const val MAP = "00000000-0000-4000-8000-0000000000a1"
    const val DATA_LAYER = "00000000-0000-4000-8000-0000000000d1"
    const val FORM = "00000000-0000-4000-8000-0000000000f1"
    const val FORM_COLLECTION = "00000000-0000-4000-8000-0000000000c2"
    const val FORM_DATA_LAYER = "00000000-0000-4000-8000-0000000000d2"
    const val FORM_LAYER_KEY = "responses"
    const val AREA = "area-1"
    const val PACKAGE = "pkg-1"
    val LAYER_KEYS = listOf("points", "lines", "polygons")
  }

  /** The bytes of the fixture PMTiles basemap (also the offline package download). */
  fun basemapBytes(): ByteArray = bytes("basemap.pmtiles")

  fun reset() {
    log.clear()
    failures.clear()
    conflicts.clear()
    liveFeatures.clear()
    onEntityLookup = null
    networkDown = false
    tokenSubject = FixtureTokens.SUBJECT
    formFirstCollection = false
    pickLists.clear()
    geojsonOverride = null
    deltaOverride = null
  }

  /**
   * Make the next [times] PATCH or DELETE of [globalId] answer 409
   * `feature-conflict`, carrying [currentJson] as the server's current
   * version (a GeoJSON Feature, or the literal `null` for "deleted in
   * between"), the way the real guard does.
   */
  fun conflictNext(globalId: String, currentJson: String = "null", times: Int = 1) {
    conflicts += Conflict(globalId, currentJson, times)
  }

  /** Called with the globalId at the start of every `GET .../features?entity=` lookup, so a test can look at the phone while the app waits on the portal. */
  @Volatile var onEntityLookup: ((String) -> Unit)? = null

  /** What `GET .../features?entity={globalId}` returns for [globalId]: one GeoJSON Feature. Unset means no such feature. */
  fun setLiveFeature(globalId: String, featureJson: String) {
    liveFeatures[globalId] = featureJson
  }

  /** Make the next [times] requests whose path contains [pathContains] answer [status]. */
  fun failNext(pathContains: String, status: Int, times: Int = 1, method: String? = null, code: String? = null, html: Boolean = false) {
    failures += Failure(method, pathContains, status, times, code, html)
  }

  /** Requests whose path contains [fragment], in the order they arrived. */
  fun requestsTo(fragment: String): List<Recorded> = requests.filter { fragment in it.path }

  /**
   * A fresh engine over the shared state. Each
   * [org.gratisgis.field.core.network.PortalClient] closes its engine
   * with the client, so hand every client its own.
   */
  fun engine(): HttpClientEngine = MockEngine { request -> handle(request) }

  private fun MockRequestHandleScope.handle(request: HttpRequestData): HttpResponseData {
    val method = request.method.value
    val path = request.url.encodedPath
    log += Recorded(
      method = method,
      path = path,
      query = request.url.encodedQuery,
      authorization = request.headers[HttpHeaders.Authorization],
      dataCollectionId = request.headers["x-data-collection-id"],
      body = when (val b = request.body) {
        is TextContent -> b.text
        is FormDataContent -> b.formData.formUrlEncode()
        else -> null
      },
    )
    if (networkDown) throw IOException("fixture network is down")
    val failure = failures.firstOrNull { f ->
      f.remaining > 0 && path.contains(f.pathContains) && (f.method == null || f.method == method)
    }
    if (failure != null) {
      failure.remaining -= 1
      // A proxy's own error page is not JSON and carries no code; the portal's refusals carry one.
      if (failure.html) return respond("<html><body>Forbidden</body></html>", HttpStatusCode.fromValue(failure.status), headersOf(HttpHeaders.ContentType, "text/html"))
      return refuse(failure.status, "fixture refused with ${failure.status}", failure.code)
    }
    return route(request, method, path)
  }

  private fun MockRequestHandleScope.route(request: HttpRequestData, method: String, path: String): HttpResponseData {
    val realm = "/auth/realms/gratis-gis/"
    return when {
      method == "GET" && path == "/api/portal-info" -> ok(resource("portal-info.json"))
      method == "GET" && path == "${realm}.well-known/openid-configuration" -> ok(resource("openid-configuration.json"))
      method == "POST" && path == "${realm}protocol/openid-connect/token" -> ok(tokenResponse())
      method == "GET" && path == "/api/items" ->
        ok(
          when {
            request.url.parameters["type"] == "basemap" -> resource("items-basemaps.json")
            formFirstCollection ->
              resource("items-collections.json").trimEnd().removeSuffix("]") + "," + resource("item-formfirst-collection.json") + "]"
            else -> resource("items-collections.json")
          },
        )
      path.startsWith("/api/items/") -> itemsRoute(request, method, path.removePrefix("/api/items/"))
      method == "POST" && path == "/api/storage/presign-upload" -> ok(presign())
      method == "PUT" && path.startsWith("/storage/upload/") -> respond("", HttpStatusCode.OK)
      method == "POST" && path == "/api/field/queue-manifest" -> respond("", HttpStatusCode.NoContent)
      else -> refuse(404, "fixture has no route for $method $path")
    }
  }

  private fun MockRequestHandleScope.itemsRoute(request: HttpRequestData, method: String, rest: String): HttpResponseData {
    val parts = rest.split('/')
    val id = parts[0]
    if (parts.size == 1 && method == "GET") {
      return when (id) {
        Ids.COLLECTION -> ok(resource("item-collection.json"))
        Ids.MAP -> ok(resource("item-map.json"))
        Ids.DATA_LAYER -> ok(resource("item-datalayer.json"))
        Ids.FORM -> ok(resource("item-form.json"))
        Ids.FORM_COLLECTION -> ok(resource("item-formfirst-collection.json"))
        Ids.FORM_DATA_LAYER -> ok(resource("item-formfirst-datalayer.json"))
        else -> pickLists[id]?.let { ok("""{"id":"$id","title":"Pick list","type":"pick_list","data":$it}""") } ?: refuse(404, "No item $id")
      }
    }
    if (method == "GET" && parts.size == 2 && parts[1] == "offline-areas" && id == Ids.COLLECTION) {
      return ok(resource("offline-areas.json"))
    }
    if (method == "GET" && parts.size == 4 && parts[1] == "offline-packages" && parts[3] == "file" && id == Ids.COLLECTION) {
      return respond(basemapBytes(), HttpStatusCode.OK, headersOf(HttpHeaders.ContentType, "application/octet-stream"))
    }
    if ((id == Ids.DATA_LAYER || id == Ids.FORM_DATA_LAYER) && parts.size >= 4 && parts[1] == "layers") {
      val key = parts[2]
      val keys = if (id == Ids.DATA_LAYER) Ids.LAYER_KEYS else listOf(Ids.FORM_LAYER_KEY)
      if (key !in keys) return refuse(404, "No layer $key")
      val tail = parts.drop(3)
      if (method == "GET" && tail == listOf("geojson")) {
        geojsonOverride?.invoke(key, request.url.parameters["cursor"])?.let { return ok(it) }
        return ok(if (id == Ids.DATA_LAYER) resource("layer-$key-geojson.json") else """{"type":"FeatureCollection","features":[]}""")
      }
      if (method == "GET" && tail == listOf("delta")) {
        val since = request.url.parameters["since"]?.toLongOrNull() ?: 0L
        deltaOverride?.invoke(key, since, request.url.parameters["access"] == "fingerprint")?.let { return ok(it) }
        return ok(resource("layer-delta.json"))
      }
      if (method == "POST" && tail == listOf("features")) return ok(insertResponse(request))
      if (method == "GET" && tail == listOf("features")) {
        request.url.parameters["entity"]?.let { onEntityLookup?.invoke(it) }
        val live = request.url.parameters["entity"]?.let { liveFeatures[it] }
        return ok("""{"type":"FeatureCollection","features":[${live ?: ""}]}""")
      }
      if (method == "PATCH" && tail.size == 3 && tail[0] == "features" && tail[2] == "photos") {
        return ok("""{"type":"Feature","id":"${tail[1]}","properties":{"_global_id":"${tail[1]}","_observation_id":"obs-after-${tail[1]}"}}""")
      }
      if ((method == "PATCH" || method == "DELETE") && tail.size == 2 && tail[0] == "features") {
        val gid = tail[1]
        val conflict = conflicts.firstOrNull { it.globalId == gid && it.remaining > 0 }
        if (conflict != null) {
          conflict.remaining -= 1
          return respond(
            """{"statusCode":409,"message":"This feature changed on the server.","code":"feature-conflict","current":${conflict.currentJson}}""",
            HttpStatusCode.Conflict,
            jsonHeaders,
          )
        }
        return ok("""{"properties":{"_global_id":"$gid","_observation_id":"obs-after-$gid"}}""")
      }
      if (method == "GET" && tail.size == 3 && tail[0] == "features" && tail[2] == "attachments") {
        return ok((1..existingAttachments).joinToString(",", "[", "]") { """{"id":"att-$it","fileName":"photo-$it.jpg","mime":"image/jpeg","sizeBytes":10,"storageUrl":"/api/portal/storage/private/feature-attachment/att-$it.jpg"}""" })
      }
      if (method == "DELETE" && tail.size == 4 && tail[0] == "features" && tail[2] == "attachments") {
        return respond("", HttpStatusCode.NoContent, jsonHeaders)
      }
      if (method == "POST" && tail.size == 3 && tail[0] == "features" && tail[2] == "attachments") {
        return respond("""{"id":"attachment-1"}""", HttpStatusCode.Created, jsonHeaders)
      }
    }
    return refuse(404, "fixture has no route for $method /api/items/$rest")
  }

  private fun tokenResponse(): String =
    """{"access_token":"${FixtureTokens.accessToken(issuer, subject = tokenSubject)}","refresh_token":"fixture-refresh-token","expires_in":300,"token_type":"Bearer","scope":"openid offline_access"}"""

  private fun presign(): String {
    val n = synchronized(this) { ++uploads }
    return """{"uploadUrl":"$baseUrl/storage/upload/$n","key":"fixture/$n","publicUrl":"$baseUrl/storage/public/$n","maxBytes":20000000}"""
  }

  /** Echoes the request's globalIds so the drain can mark each row done. */
  private fun insertResponse(request: HttpRequestData): String {
    val text = (request.body as? TextContent)?.text ?: "{}"
    val ids: List<String> = runCatching {
      val features = json.parseToJsonElement(text).jsonObject["features"] as? JsonArray ?: JsonArray(emptyList())
      features.map { it.jsonObject.getValue("globalId").jsonPrimitive.content }
    }.getOrDefault(emptyList())
    val quoted = ids.joinToString(",") { "\"$it\"" }
    return """{"inserted":${ids.size},"deduplicated":0,"globalIds":[$quoted]}"""
  }

  private fun MockRequestHandleScope.ok(body: String): HttpResponseData =
    respond(body.replace("{{BASE}}", baseUrl), HttpStatusCode.OK, jsonHeaders)

  private fun MockRequestHandleScope.refuse(status: Int, message: String, code: String? = null): HttpResponseData =
    respond(
      """{"statusCode":$status,"message":"$message"${if (code != null) ",\"code\":\"$code\"" else ""}}""",
      HttpStatusCode.fromValue(status),
      jsonHeaders,
    )

  private fun resource(name: String): String = bytes(name).toString(Charsets.UTF_8)

  private fun bytes(name: String): ByteArray {
    val stream = FixturePortal::class.java.classLoader!!.getResourceAsStream("fixtures/$name")
      ?: error("Fixture resource fixtures/$name is missing")
    return stream.use { it.readBytes() }
  }

  companion object {
    const val DEFAULT_BASE = "https://fixture.gratisgis.test"
  }
}
