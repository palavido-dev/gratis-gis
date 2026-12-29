// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import io.ktor.client.HttpClient
import io.ktor.client.call.body
import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.HttpResponseValidator
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.plugins.HttpTimeoutConfig
import io.ktor.client.plugins.onUpload
import io.ktor.client.plugins.api.createClientPlugin
import io.ktor.client.plugins.auth.Auth
import io.ktor.client.plugins.auth.AuthCircuitBreaker
import io.ktor.client.plugins.auth.providers.BearerTokens
import io.ktor.client.plugins.auth.providers.bearer
import io.ktor.client.plugins.contentnegotiation.ContentNegotiation
import io.ktor.client.plugins.defaultRequest
import io.ktor.client.plugins.timeout
import io.ktor.client.request.delete
import io.ktor.client.request.HttpSendPipeline
import io.ktor.client.request.get
import io.ktor.client.request.header
import io.ktor.client.request.parameter
import io.ktor.client.request.patch
import io.ktor.client.request.post
import io.ktor.client.request.prepareGet
import io.ktor.client.request.put
import io.ktor.client.request.setBody
import io.ktor.client.statement.bodyAsChannel
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.util.cio.readChannel
import io.ktor.http.HttpStatusCode
import io.ktor.http.contentType
import io.ktor.http.encodeURLPathPart
import io.ktor.serialization.kotlinx.json.json
import io.ktor.util.pipeline.PipelinePhase
import io.ktor.utils.io.readAvailable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A list read from the portal, and whether it is known to be the whole list (nothing past it, nothing skipped). */
data class PagedItems(val items: List<ItemSummary>, val complete: Boolean)

/**
 * The portal-api client. One instance per signed-in portal.
 *
 * Routes here are portal-api's own (`/api/...`), reached directly:
 * the web client goes through a BFF that this app does not have, so
 * anything the web runtime seems to get for free (anonymous rewrites,
 * revalidation, long-timeout agents) is not here either. See
 * docs/mobile-field-app.md, "What the app talks to".
 */
class PortalClient(
  /** `PortalInfo.api.baseUrl`, ending in `/api`, no trailing slash. */
  val apiBaseUrl: String,
  private val tokens: TokenProvider,
  engine: HttpClientEngine = OkHttp.create(),
) : AutoCloseable {

  val json: Json = defaultJson

  val http: HttpClient = HttpClient(engine) {
    expectSuccess = false
    defaultRequest {
      url(apiBaseUrl.trimEnd('/') + "/")
    }
    install(ContentNegotiation) { json(json) }
    install(HttpTimeout) {
      connectTimeoutMillis = 15_000
      requestTimeoutMillis = 60_000
      socketTimeoutMillis = 60_000
    }
    // Auth also answers a 401 challenge by adding the token and retrying, whatever the host. A request to
    // anything but the API (a presigned storage URL) is marked so Auth leaves it alone, challenge or not.
    install(
      createClientPlugin("ApiHostOnly") {
        onRequest { request, _ ->
          if (!isApiUrl(apiBaseUrl, request.url.build())) request.attributes.put(AuthCircuitBreaker, Unit)
        }
      },
    )
    // The last step before the network, on every hop. `ApiHostOnly` above sees only the first request; a redirect, or a
    // 401 challenge answered with a fresh token, builds a new request that it never sees. Whatever led here, a request to
    // anything but the API leaves with no token and is marked so Auth does not answer its challenge either.
    install(
      createClientPlugin("ForeignHostNoToken") {
        val phase = PipelinePhase("ForeignHostNoToken")
        client.sendPipeline.insertPhaseBefore(HttpSendPipeline.Engine, phase)
        client.sendPipeline.intercept(phase) {
          if (!isApiUrl(apiBaseUrl, context.url.build())) {
            context.headers.remove(HttpHeaders.Authorization)
            context.attributes.put(AuthCircuitBreaker, Unit)
          }
        }
      },
    )
    install(Auth) {
      bearer {
        loadTokens { tokens.accessToken()?.let { BearerTokens(it, "") } }
        refreshTokens { tokens.refreshAccessToken()?.let { BearerTokens(it, "") } }
        // Presigned PUTs to the storage host must not carry the
        // header (it invalidates the signature); only the api host
        // gets it, up front or after a 401 (see ApiHostOnly above).
        sendWithoutRequest { request -> isApiUrl(apiBaseUrl, request.url.build()) }
      }
    }
    HttpResponseValidator {
      validateResponse { response ->
        val apiAnswer = isApiUrl(apiBaseUrl, response.call.request.url)
        if (apiAnswer && response.status.value < 400) tokens.noteResponse(response.status.value, null)
        if (response.status.value >= 400) {
          val text = runCatching { response.bodyAsText() }.getOrDefault("")
          val parsed = runCatching { defaultJson.parseToJsonElement(text) as? JsonObject }.getOrNull()
          if (apiAnswer) {
            val sent = response.call.request.headers[HttpHeaders.Authorization]?.removePrefix("Bearer ")?.trim()
            tokens.noteResponse(response.status.value, (parsed?.get("code") as? kotlinx.serialization.json.JsonPrimitive)?.content, sent)
          }
          throw PortalError.forStatus(
            status = response.status.value,
            message = errorMessage(response.status, text),
            retryAfter = response.headers[HttpHeaders.RetryAfter],
            body = runCatching { defaultJson.parseToJsonElement(text) as? JsonObject }.getOrNull(),
          )
        }
      }
    }
  }

  /**
   * `GET /api/items?type=data_collection&full=1`, read to the end. A collection with neither a
   * `mapId` nor `targets` has nothing to open and is left out; a form-first
   * collection (no map, a list of targets) is kept.
   */
  suspend fun listCollections(pageSize: Int = Companion.LIST_PAGE): List<ItemSummary> = listCollectionsPaged(pageSize).items

  /**
   * [listCollections] with whether the list is known to be whole. The full row is asked for because the cards need its
   * data (the map, the form targets, how it opens, its network); the list is read a page at a time.
   */
  suspend fun listCollectionsPaged(pageSize: Int = Companion.LIST_PAGE): PagedItems {
    val all = readAllPages("data_collection", full = true, pageSize = pageSize)
    return all.copy(items = all.items.filter { it.isUsable() })
  }

  /**
   * `GET /api/items?type=network`: the utility networks the signed-in person can open, read to the end. A portal that
   * predates networks does not know the type and answers with every item, so the answer is filtered here too.
   */
  suspend fun listNetworks(pageSize: Int = Companion.LIST_PAGE): List<ItemSummary> = listNetworksPaged(pageSize).items

  /** [listNetworks] with whether the list is known to be whole. */
  suspend fun listNetworksPaged(pageSize: Int = Companion.LIST_PAGE): PagedItems {
    val all = readAllPages("network", full = false, pageSize = pageSize)
    return all.copy(items = all.items.filter { it.type == "network" })
  }

  /**
   * Reads `GET /api/items?type=...` page by page (`limit` and `offset`; the portal sorts by when each changed, then by id,
   * so a page edge never splits a tie). A row met twice counts once. [PagedItems.complete] is true only when the end was
   * reached, every page reported the same `X-Total-Count` as the first, and the rows read are exactly that many. A count
   * that changes between pages means the list moved while it was read (a row removed shifts the later rows up, and one
   * would be skipped), so the read starts again, up to [READ_TRIES] times, and otherwise reports incomplete. A failed page
   * throws, so a list with a hole is never handed on as whole.
   */
  private suspend fun readAllPages(type: String, full: Boolean, pageSize: Int): PagedItems {
    var last = PagedItems(emptyList(), complete = false)
    repeat(READ_TRIES) {
      last = readPagesOnce(type, full, pageSize)
      if (last.complete) return last
    }
    return last
  }

  private suspend fun readPagesOnce(type: String, full: Boolean, pageSize: Int): PagedItems {
    val seen = LinkedHashMap<String, ItemSummary>()
    var total: Int? = null
    for (page in 0 until MAX_LIST_PAGES) {
      val response = http.get("items") {
        parameter("type", type)
        if (full) parameter("full", "1")
        parameter("limit", pageSize)
        parameter("offset", page * pageSize)
      }
      val rows = response.body<List<ItemSummary>>()
      val count = response.headers["X-Total-Count"]?.toIntOrNull()
      // The count is taken from the first page; every later page must say the same, or the list moved while it was read.
      if (page == 0) total = count else if (count != total) return PagedItems(seen.values.toList(), complete = false)
      val before = seen.size
      for (row in rows) seen[row.id] = row
      // A portal that ignores `offset` sends the same rows again: stop rather than loop, and say the list is not known whole.
      if (rows.isNotEmpty() && seen.size == before) return PagedItems(seen.values.toList(), complete = false)
      if (rows.size < pageSize) {
        // Exactly the count the portal gave; without one (an older portal), the short page is the end.
        return PagedItems(seen.values.toList(), complete = total == null || seen.size == total)
      }
    }
    return PagedItems(seen.values.toList(), complete = false)
  }

  /**
   * Whether the portal says this item is gone for the signed-in person: 404 (deleted) or 403 (no longer shared). Any
   * other answer (401, a timeout, a server error) says nothing, so it is never "gone". Used before a saved copy is deleted.
   */
  suspend fun itemIsGone(id: String): Boolean =
    try {
      getItem(id)
      false
    } catch (_: PortalError.NotFound) {
      true
    } catch (e: PortalError.Auth) {
      e.status == 403
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (_: Throwable) {
      false
    }

  /** `GET /api/items?type=basemap&full=1`: the org's basemap library, for the map's picker. */
  suspend fun listBasemaps(limit: Int = 200): List<ItemSummary> =
    http.get("items") {
      parameter("type", "basemap")
      parameter("full", "1")
      parameter("limit", limit)
    }.body()

  /**
   * `GET /api/items/{id}/preview.jpg`: a small picture of a collection's map. [etag] is the one stored with the picture
   * on the phone; the portal answers 304 ([CollectionPreview.notModified]) when nothing changed. [CollectionPreview.bytes]
   * is null when the portal has none to draw (an older portal, a form-only collection, a basemap it cannot render).
   */
  suspend fun getCollectionPreview(id: String, etag: String? = null): CollectionPreview =
    try {
      val response = http.get("items/${id.encodeURLPathPart()}/preview.jpg") { if (etag != null) header(HttpHeaders.IfNoneMatch, etag) }
      if (response.status.value == 304) {
        CollectionPreview(notModified = true, bytes = null, etag = etag, attribution = "")
      } else {
        val bytes: ByteArray = response.body()
        CollectionPreview(
          notModified = false,
          bytes = bytes.takeIf { it.isNotEmpty() && it.size <= 512 * 1024 },
          etag = response.headers[HttpHeaders.ETag],
          attribution = response.headers["X-Preview-Attribution"]?.let { java.net.URLDecoder.decode(it, "UTF-8") }.orEmpty(),
        )
      }
    } catch (_: PortalError.NotFound) {
      CollectionPreview(notModified = false, bytes = null, etag = null, attribution = "")
    }

  /** `GET /api/items/collection-groups`: the sharing groups the person is in that hold collections, with what is in each. */
  suspend fun getCollectionGroups(): List<CollectionGroup> =
    http.get("items/collection-groups").body<CollectionGroupsResponse>().groups

  /**
   * `GET /api/items/{id}/field-access`: what this account may do on each layer of a collection, as the portal's JSON. Null
   * when the portal does not answer (an older portal, a poor link), so the app keeps what the layer settings say.
   */
  suspend fun getFieldAccess(collectionId: String): String? = try {
    http.get("items/${collectionId.encodeURLPathPart()}/field-access").body<JsonObject>().toString()
  } catch (t: kotlin.coroutines.cancellation.CancellationException) {
    throw t
  } catch (t: Throwable) {
    null
  }

  /**
   * [getFieldAccess] for a decision: tells apart an answer, the portal saying this account may not see the collection (or
   * that it does not exist there), and no answer at all (no connection, a server fault, an expired session).
   */
  suspend fun checkFieldAccess(collectionId: String): FieldAccessCheck = try {
    FieldAccessCheck.Answered(http.get("items/${collectionId.encodeURLPathPart()}/field-access").body<JsonObject>().toString())
  } catch (t: kotlin.coroutines.cancellation.CancellationException) {
    throw t
  } catch (e: PortalError.NotFound) {
    FieldAccessCheck.Refused
  } catch (e: PortalError.Auth) {
    if (e.status == 403) FieldAccessCheck.Refused else FieldAccessCheck.NoAnswer
  } catch (t: Throwable) {
    FieldAccessCheck.NoAnswer
  }

  /** `GET /api/items/{id}`. */
  suspend fun getItem(id: String): ItemSummary = http.get("items/${id.encodeURLPathPart()}").body()

  /**
   * `GET /api/items/{dataLayerId}/rule-lists[?layer=key]`: which pick list each name a layer's rules read means, as
   * the portal resolves it for the layer's owner (layer key to name to pick list item id, or null when the portal
   * found no pick list for the name), and the org's time zone, which every rules call passes so a date the phone
   * fills agrees with the portal's. Null when the portal does not answer, so the caller keeps what it holds.
   */
  suspend fun getRuleLists(dataLayerId: String, layerKey: String? = null): RuleListsAnswer? = try {
    val path = "items/${dataLayerId.encodeURLPathPart()}/rule-lists" + (layerKey?.let { "?layer=" + it.encodeURLPathPart() } ?: "")
    val body = http.get(path).body<JsonObject>()
    val lists = (body["lists"] as? JsonObject).orEmpty().mapNotNull { (key, names) ->
      val o = names as? JsonObject ?: return@mapNotNull null
      key to o.mapValues { (_, v) -> (v as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content }
    }.toMap()
    val zone = (body["timeZone"] as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotEmpty() }
    RuleListsAnswer(lists, zone)
  } catch (t: kotlin.coroutines.cancellation.CancellationException) {
    throw t
  } catch (t: Throwable) {
    null
  }

  /**
   * `GET /api/items/{id}/layers/{layerKey}/tilejson.json`: the `bounds` it carries, `[west, south, east, north]`,
   * for a layer whose item records no extent of its own. Null when the portal leaves bounds out (a viewer
   * narrowed to part of the layer) or the layer is empty.
   */
  suspend fun getLayerBounds(dataLayerId: String, layerKey: String): List<Double>? {
    val doc: JsonObject = http.get("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/tilejson.json").body()
    val box = (doc["bounds"] as? kotlinx.serialization.json.JsonArray)
      ?.mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content?.toDoubleOrNull() }
    return box?.takeIf { it.size == 4 }
  }

  /** `GET /api/items/{id}/offline-areas`. */
  suspend fun listOfflineAreas(itemId: String): OfflineAreasResponse =
    http.get("items/${itemId.encodeURLPathPart()}/offline-areas").body()

  /**
   * `POST /api/items/{id}/offline-requests`: choose an area on this
   * phone. The portal snaps the box, queues the streets map and the
   * imagery ticked, and answers with the area as it stands (a box
   * already built is ready at once).
   */
  suspend fun requestOfflineArea(itemId: String, request: OfflineAreaRequest): OfflineAreaWithPackage {
    val response: OfflineAreaRequestResponse = http.post("items/${itemId.encodeURLPathPart()}/offline-requests") {
      contentType(ContentType.Application.Json)
      setBody(request.copy(imageryMaxZoom = OfflineImageryDetail.forStreets(request.maxZoom)))
    }.body()
    return response.area
  }

  /** `POST /api/items/{id}/offline-estimate`: what each map would cost for a box. */
  suspend fun estimateOffline(itemId: String, request: OfflineEstimateRequest): OfflineEstimateResponse =
    http.post("items/${itemId.encodeURLPathPart()}/offline-estimate") {
      contentType(ContentType.Application.Json)
      setBody(request.copy(imageryMaxZoom = OfflineImageryDetail.forStreets(request.maxZoom)))
    }.body()

  /** `PATCH /api/items/{id}/offline-requests/{areaId}`: rename one of this person's own areas. */
  suspend fun renameOfflineArea(itemId: String, areaId: String, name: String) {
    http.patch("items/${itemId.encodeURLPathPart()}/offline-requests/${areaId.encodeURLPathPart()}") {
      contentType(ContentType.Application.Json)
      setBody(OfflineAreaRename(name))
    }
  }

  /** `DELETE /api/items/{id}/offline-requests/{areaId}`: forget one of this person's own areas. */
  suspend fun forgetOfflineArea(itemId: String, areaId: String) {
    http.delete("items/${itemId.encodeURLPathPart()}/offline-requests/${areaId.encodeURLPathPart()}")
  }

  /**
   * `GET /api/items/{id}/layers/{layerKey}/geojson`, as text. The
   * caller parses it; a layer can be tens of MB and the store keeps
   * the raw feature JSON anyway. Pass `limit` (and then `cursor` and
   * `at` from the previous page's `nextCursor` / `asOf`) for a keyset
   * paged read, which a server with GRATIS_FEATURE_QUERY_PAGE=required
   * insists on.
   */
  suspend fun getLayerGeoJson(
    dataLayerId: String,
    layerKey: String,
    bbox: List<Double>? = null,
    limit: Int? = null,
    cursor: String? = null,
    at: String? = null,
    dataCollectionId: String? = null,
  ): String =
    http.get("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/geojson") {
      if (dataCollectionId != null) headers.append("x-data-collection-id", dataCollectionId)
      // A large page on a slow link can take longer than the client's
      // 60 s whole-request limit; the socket timeout still catches a
      // stalled transfer.
      timeout { requestTimeoutMillis = HttpTimeoutConfig.INFINITE_TIMEOUT_MS }
      if (bbox != null) parameter("bbox", bbox.joinToString(","))
      if (limit != null) parameter("limit", limit)
      if (cursor != null) parameter("cursor", cursor)
      if (at != null) parameter("at", at)
    }.bodyAsText()

  /**
   * `GET /api/items/{id}/layers/{layerKey}/delta?since=N`. Observation
   * log since the given syncVersion cursor (inclusive lower bound is
   * exclusive on the server: changes with syncVersion > since). Used
   * by OfflineDownloader for incremental refresh; pass `limit=1`
   * before a full GeoJSON pull to read the head cursor without applying
   * rows. `after` is the previous truncated page's `nextAfter`, sent
   * with `since = nextSince` (docs/sync-protocol.md).
   */
  suspend fun getLayerDelta(
    dataLayerId: String,
    layerKey: String,
    since: Long,
    limit: Int? = null,
    after: String? = null,
    /** Only changes inside this box, `[west, south, east, north]`;
     *  used for a layer whose cache is limited to the offline areas. */
    bbox: List<Double>? = null,
    /** Also ask for the access fingerprint (see [LayerDeltaResponse.accessFingerprint]). */
    access: Boolean = false,
  ): LayerDeltaResponse =
    http.get("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/delta") {
      parameter("since", since)
      if (bbox != null) parameter("bbox", bbox.joinToString(","))
      if (after != null) parameter("after", after)
      if (limit != null) parameter("limit", limit)
      if (access) parameter("access", "fingerprint")
    }.body()

  /**
   * `GET /api/items/{id}/offline-packages/{packageId}/file`, streamed
   * to `sink`. Returns bytes written. The caller writes to a temp file
   * and renames on success so a partial download never looks complete.
   */
  suspend fun downloadOfflinePackage(
    itemId: String,
    packageId: String,
    sink: java.io.OutputStream,
    onProgress: (received: Long, total: Long?) -> Unit = { _, _ -> },
  ): Long {
    var received = 0L
    http.prepareGet("items/${itemId.encodeURLPathPart()}/offline-packages/${packageId.encodeURLPathPart()}/file") {
      // The client-wide request timeout covers reading the body too,
      // so a package that takes more than a minute would be cut off
      // part way, every time. No overall limit here; the socket
      // timeout still ends a download that stops moving.
      timeout { requestTimeoutMillis = HttpTimeoutConfig.INFINITE_TIMEOUT_MS }
    }.execute { response ->
      val total = response.headers[HttpHeaders.ContentLength]?.toLongOrNull()
      val channel = response.bodyAsChannel()
      val buffer = ByteArray(64 * 1024)
      while (true) {
        val n = channel.readAvailable(buffer, 0, buffer.size)
        if (n < 0) break
        if (n == 0) {
          if (channel.isClosedForRead) break
          continue
        }
        sink.write(buffer, 0, n)
        received += n
        onProgress(received, total)
      }
    }
    sink.flush()
    return received
  }

  /**
   * `GET /api/networks/{id}/package?max=…`: a utility network as newline-delimited JSON, one line at a
   * time. Each line goes to [onLine] as it arrives, so the phone never holds the whole download. Send the
   * [etag] from a previous download to get [NetworkPackageResult.NotModified] without a body. Only a stream that ends
   * with the `end` line is [NetworkPackageResult.Done] and carries an ETag worth keeping; one that ends
   * on `tooLarge` is [NetworkPackageResult.TooLarge], and anything else is [NetworkPackageResult.Incomplete].
   */
  suspend fun streamNetworkPackage(
    networkId: String,
    max: Int,
    etag: String? = null,
    onLine: suspend (String) -> Unit,
  ): NetworkPackageResult {
    var result: NetworkPackageResult = NetworkPackageResult.Incomplete
    var lastLine: String? = null
    val deliver: suspend (String) -> Unit = { l ->
      lastLine = l
      onLine(l)
    }
    http.prepareGet("networks/$networkId/package") {
      parameter("max", max)
      if (etag != null) header(HttpHeaders.IfNoneMatch, etag)
      // Like an offline package, a big network takes longer than the client-wide request timeout.
      timeout { requestTimeoutMillis = HttpTimeoutConfig.INFINITE_TIMEOUT_MS }
    }.execute { response ->
      if (response.status == HttpStatusCode.NotModified) {
        result = NetworkPackageResult.NotModified
        return@execute
      }
      val channel = response.bodyAsChannel()
      val buffer = ByteArray(64 * 1024)
      val line = java.io.ByteArrayOutputStream()
      while (true) {
        val n = channel.readAvailable(buffer, 0, buffer.size)
        if (n < 0) break
        if (n == 0) {
          if (channel.isClosedForRead) break
          continue
        }
        var start = 0
        for (i in 0 until n) {
          if (buffer[i] == NEWLINE) {
            line.write(buffer, start, i - start)
            if (line.size() > 0) deliver(line.toString(Charsets.UTF_8.name()))
            line.reset()
            start = i + 1
          }
        }
        line.write(buffer, start, n - start)
        // A page of features is a few MB at most; a line far past that is not a package.
        if (line.size() > MAX_LINE_BYTES) throw java.io.IOException("A network package line is too long")
      }
      if (line.size() > 0) deliver(line.toString(Charsets.UTF_8.name()))
      val last = lastLine
      result = when {
        last == null -> NetworkPackageResult.Incomplete
        last.startsWith(TOO_LARGE_PREFIX) -> NetworkPackageResult.TooLarge(max)
        last.startsWith(END_PREFIX) -> NetworkPackageResult.Done(response.headers[HttpHeaders.ETag])
        else -> NetworkPackageResult.Incomplete
      }
    }
    return result
  }

  /**
   * `GET /api/items/{id}/layers/{key}/features?entity=…` as text.
   * Single-feature lookup used before conflict re-apply so the write
   * carries the live `_observation_id` (mirrors portal-web probe).
   */
  suspend fun getFeaturesByEntity(dataLayerId: String, layerKey: String, entity: String, dataCollectionId: String? = null): String =
    http.get("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/features") {
      if (dataCollectionId != null) headers.append("x-data-collection-id", dataCollectionId)
      parameter("entity", entity)
    }.bodyAsText()

  /**
   * [getFeaturesByEntity] for a caller that must not act on a guess: the body only when the portal answered 2xx with a JSON
   * object, null for anything else (a 401, a 5xx, a proxy's error page) and when the phone cannot reach it at all.
   */
  suspend fun getFeaturesByEntityChecked(dataLayerId: String, layerKey: String, entity: String, dataCollectionId: String? = null): String? {
    val response = try {
      http.get("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/features") {
        if (dataCollectionId != null) headers.append("x-data-collection-id", dataCollectionId)
        parameter("entity", entity)
      }
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (_: Throwable) {
      return null
    }
    if (!response.status.value.let { it in 200..299 }) return null
    val text = response.bodyAsText()
    return text.takeIf { runCatching { Json.parseToJsonElement(it) is JsonObject }.getOrDefault(false) }
  }

  /**
   * `GET .../features-search` (for a [query]) or `.../features-page` (with none) of one sublayer, as text: at most [limit]
   * features the caller's own scope lets them read. A search answers `results` (with `id`, `properties`, `point`); a page
   * answers `features` (with `id`, `properties`; no places).
   */
  suspend fun searchLayerFeatures(dataLayerId: String, layerKey: String, query: String, limit: Int, bbox: String? = null): String {
    val base = "items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}"
    return if (query.isBlank()) {
      http.get("$base/features-page") {
        parameter("limit", limit)
        // A page carries no places unless asked: one point each is enough to say which is nearest.
        parameter("geometry", "centroid")
        // Only the features around the person, so a first list can be nearest first.
        if (bbox != null) parameter("bbox", bbox)
      }.bodyAsText()
    } else {
      http.get("$base/features-search") {
        parameter("q", query.trim())
        parameter("limit", limit)
      }.bodyAsText()
    }
  }

  /**
   * `GET .../features-search?exact=1`: the features of one sublayer whose [fields] (its barcode questions)
   * hold exactly [code], ignoring case, spaces at the ends and the UPC-A or EAN-13 form. For scan to find on
   * a collection that is not downloaded. The portal applies the caller's own scope, so this only returns what
   * they may see. Returns the response body: `results` with `id`, `properties` and `point` as `[lon, lat]`.
   */
  suspend fun findByCode(dataLayerId: String, layerKey: String, code: String, fields: List<String>, dataCollectionId: String? = null): String =
    http.get("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/features-search") {
      if (dataCollectionId != null) headers.append("x-data-collection-id", dataCollectionId)
      parameter("q", code)
      parameter("fields", fields.joinToString(","))
      parameter("exact", "1")
      parameter("limit", 50)
    }.bodyAsText()

  /**
   * `GET .../features/{globalId}/related`: per related table of the feature, its count under the caller's
   * own scope, the newest few records and whether the caller may add one. For a collection that is not
   * downloaded; a downloaded one lists its related records from Room.
   */
  suspend fun getRelated(dataLayerId: String, layerKey: String, globalId: String, latest: Int, dataCollectionId: String? = null): JsonObject {
    val text = http.get("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/features/${globalId.encodeURLPathPart()}/related") {
      if (dataCollectionId != null) headers.append("x-data-collection-id", dataCollectionId)
      parameter("latest", latest)
    }.bodyAsText()
    return json.parseToJsonElement(text) as? JsonObject ?: JsonObject(emptyMap())
  }

  /** `POST /api/items/{id}/layers/{key}/features`. Throws PortalError on refusal. */
  suspend fun insertFeatures(dataLayerId: String, layerKey: String, body: InsertFeaturesRequest, dataCollectionId: String? = null): InsertFeaturesResponse =
    http.post("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/features") {
      if (dataCollectionId != null) headers.append("x-data-collection-id", dataCollectionId)
      contentType(ContentType.Application.Json)
      setBody(body)
    }.body()

  /** `PATCH .../features/{globalId}`. Geometry omitted when null: an
   *  attribute-only edit must not erase the position. With
   *  `baseObservationId` the server refuses a stale edit with a 409
   *  (`PortalError.Conflict` carrying `current`). Pass `checkOnly =
   *  true` for a dry run that validates without writing (portal-web
   *  offline-sync does the same before a real transfer).
   *
   *  Returns the feature as the server now has it, or null when the
   *  response carries no JSON object (an older server). The drain
   *  reads its `_observation_id` to move later queued edits of the
   *  same feature onto the head this write created. */
  suspend fun patchFeature(
    dataLayerId: String,
    layerKey: String,
    globalId: String,
    properties: JsonObject,
    geometry: kotlinx.serialization.json.JsonElement?,
    baseObservationId: String? = null,
    checkOnly: Boolean = false,
    dataCollectionId: String? = null,
  ): JsonObject? {
    val body = buildJsonObject {
      put("properties", properties)
      if (geometry != null && geometry !is kotlinx.serialization.json.JsonNull) put("geometry", geometry)
      if (baseObservationId != null) put("baseObservationId", baseObservationId)
      if (checkOnly) put("checkOnly", true)
    }
    val text = http.patch("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/features/${globalId.encodeURLPathPart()}") {
      if (dataCollectionId != null) headers.append("x-data-collection-id", dataCollectionId)
      contentType(ContentType.Application.Json)
      setBody(body)
    }.bodyAsText()
    return runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull()
  }

  /**
   * `PATCH .../features/{globalId}/photos`: add photos to a record this person created, after the record was sent
   * without them. [answers] maps a photo question to the descriptors to append; the portal appends the ones whose
   * `key` is not there yet and changes nothing else, so a retry adds nothing twice. Works where editing is off or an
   * own-edit window is set. Returns the record as the portal now holds it.
   */
  suspend fun addFormPhotos(
    dataLayerId: String,
    layerKey: String,
    globalId: String,
    answers: JsonObject,
    dataCollectionId: String? = null,
  ): JsonObject? {
    val body = buildJsonObject { put("answers", answers) }
    val text = http.patch("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/features/${globalId.encodeURLPathPart()}/photos") {
      if (dataCollectionId != null) headers.append("x-data-collection-id", dataCollectionId)
      contentType(ContentType.Application.Json)
      setBody(body)
    }.bodyAsText()
    return runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull()
  }

  /** `DELETE .../features/{globalId}`, with the same optional guard
   *  and optional `checkOnly` dry run. `deleteRelated` says the person
   *  confirmed that the feature's related records go with it; without
   *  it a delete that would take any answers 409 RELATED_RECORDS_EXIST. */
  suspend fun deleteFeature(
    dataLayerId: String,
    layerKey: String,
    globalId: String,
    baseObservationId: String? = null,
    checkOnly: Boolean = false,
    dataCollectionId: String? = null,
    deleteRelated: Boolean = false,
  ) {
    http.delete("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/features/${globalId.encodeURLPathPart()}") {
      if (dataCollectionId != null) headers.append("x-data-collection-id", dataCollectionId)
      if (baseObservationId != null || checkOnly || deleteRelated) {
        contentType(ContentType.Application.Json)
        setBody(
          buildJsonObject {
            if (baseObservationId != null) put("baseObservationId", baseObservationId)
            if (checkOnly) put("checkOnly", true)
            if (deleteRelated) put("deleteRelated", true)
          },
        )
      }
    }
  }

  /**
   * `POST /api/storage/presign-upload`: a short-lived URL to PUT one
   * feature attachment to. The size is declared, so the server refuses
   * an over-cap file here and signs the accepted size into the URL.
   */
  suspend fun presignAttachmentUpload(contentType: String, sizeBytes: Long): PresignUploadResponse =
    http.post("storage/presign-upload") {
      contentType(ContentType.Application.Json)
      setBody(PresignUploadRequest(kind = "feature-attachment", contentType = contentType, sizeBytes = sizeBytes))
    }.body()

  /**
   * `PUT` the bytes to a presigned URL.
   *
   * The URL is signed (SigV4), so an Authorization header would break
   * it, and the portal's token must not go to the storage host anyway.
   * The client sends the bearer token only to the API host, and a 401
   * from this URL does not change that (`ApiHostOnly` above); the
   * Content-Type must be the one that was presigned.
   */
  suspend fun putPresigned(uploadUrl: String, bytes: ByteArray, contentType: String, onBytes: (() -> Unit)? = null) {
    http.put(uploadUrl) {
      // A photo on a poor link can take longer than the 60 s the API
      // calls get; the socket timeout still ends a stalled transfer.
      timeout { requestTimeoutMillis = HttpTimeoutConfig.INFINITE_TIMEOUT_MS }
      contentType(ContentType.parse(contentType))
      setBody(bytes)
      // Bytes leaving the phone count as progress for a send pass watching for a stall; each call brings its own hook.
      if (onBytes != null) onUpload { _, _ -> onBytes() }
    }
  }

  /**
   * Like [putPresigned], but the body is read from [file] as it is sent, a block at a time, so a clip of 25 MB is never
   * held in memory whole. The size is the file's size now, and is what the URL was signed for.
   */
  suspend fun putPresignedFile(uploadUrl: String, file: java.io.File, contentType: String, onBytes: (() -> Unit)? = null) {
    http.put(uploadUrl) {
      timeout { requestTimeoutMillis = HttpTimeoutConfig.INFINITE_TIMEOUT_MS }
      setBody(FileBody(file, ContentType.parse(contentType)))
      if (onBytes != null) onUpload { _, _ -> onBytes() }
    }
  }

  /**
   * `POST .../features/{globalId}/attachments`: register an object that
   * is already in storage. The feature has to exist on the server.
   */
  suspend fun registerAttachment(
    dataLayerId: String,
    layerKey: String,
    globalId: String,
    body: RegisterAttachmentRequest,
  ) {
    http.post("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/features/${globalId.encodeURLPathPart()}/attachments") {
      contentType(ContentType.Application.Json)
      setBody(body)
    }
  }

  /**
   * `GET .../features/{globalId}/attachments`: the attachments the
   * feature has on the server, oldest first. Throws on refusal.
   */
  suspend fun listAttachments(dataLayerId: String, layerKey: String, globalId: String): List<AttachmentSummary> =
    http.get("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/features/${globalId.encodeURLPathPart()}/attachments").body()

  /**
   * `DELETE .../features/{globalId}/attachments/{attachmentId}`: remove one layer attachment. The collection
   * header lets the portal hold an own-rows collector to the collection's own-edit window. Throws [PortalError]:
   * 404 means it is already gone, 403 a refusal (window closed, no edit rights), 409 a photo that is an answer on
   * the form (it goes by editing the record).
   */
  suspend fun deleteAttachment(
    dataLayerId: String,
    layerKey: String,
    globalId: String,
    attachmentId: String,
    dataCollectionId: String? = null,
  ) {
    http.delete("items/${dataLayerId.encodeURLPathPart()}/layers/${layerKey.encodeURLPathPart()}/features/${globalId.encodeURLPathPart()}/attachments/${attachmentId.encodeURLPathPart()}") {
      if (dataCollectionId != null) headers.append("x-data-collection-id", dataCollectionId)
    }
  }

  /**
   * The bytes at [url]: an attachment's or a form photo's `storageUrl` / `url`, which are the portal's own
   * addresses (the token goes with them; it never goes to another host, see `ApiHostOnly`). Refuses to read
   * more than [maxBytes], so a huge file cannot fill memory. Throws [PortalError] on refusal.
   */
  suspend fun getBytes(url: String, maxBytes: Long = 30L * 1024 * 1024): ByteArray {
    val target = portalUrl(apiBaseUrl, url) ?: throw PortalError.Validation(400, "Not an address on this portal.")
    val tooBig = PortalError.Validation(413, "The file is larger than $maxBytes bytes.")
    // Read as it arrives and stop at the cap, so a body with no length never sits whole in memory.
    return http.prepareGet(target).execute { response ->
      val declared = response.headers[HttpHeaders.ContentLength]?.toLongOrNull()
      if (declared != null && declared > maxBytes) throw tooBig
      val out = java.io.ByteArrayOutputStream()
      val channel = response.bodyAsChannel()
      val buffer = ByteArray(32 * 1024)
      while (true) {
        val n = channel.readAvailable(buffer, 0, buffer.size)
        if (n < 0) break
        if (n == 0) {
          if (channel.isClosedForRead) break
          continue
        }
        out.write(buffer, 0, n)
        if (out.size() > maxBytes) throw tooBig
      }
      out.toByteArray()
    }
  }

  /**
   * `POST /api/field/queue-manifest`: the device's queue, as metadata
   * only (no record payloads), so an admin can see what is waiting.
   * The server answers 204. Throws [PortalError] on refusal; the
   * caller treats that as best effort.
   */
  suspend fun postQueueManifest(body: JsonObject) {
    http.post("field/queue-manifest") {
      contentType(ContentType.Application.Json)
      setBody(body)
    }
  }

  /**
   * The current access token, refreshed when it is about to expire, or
   * null when signed out. For callers outside this client that talk to
   * the portal's API themselves (the map's vector tile requests).
   */
  suspend fun accessToken(): String? = tokens.accessToken()

  /**
   * A new access token from the refresh token, or null when that fails. For a caller that was refused
   * with 401 and retries once (the map's vector tiles). Pass the token that was refused, so a burst of
   * 401s on one expired token refreshes once, not once per request.
   */
  suspend fun refreshedAccessToken(rejected: String? = null): String? = tokens.refreshAccessToken(rejected)

  override fun close() {
    http.close()
  }

  companion object {
    /** Rows asked for in one request of a list read to the end. */
    const val LIST_PAGE = 100
    /** A stop for a list that never ends (10,000 rows). */
    private const val MAX_LIST_PAGES = 100
    /** How many times a list that moved while it was read is read again. */
    private const val READ_TRIES = 3
    private const val NEWLINE = '\n'.code.toByte()
    private const val MAX_LINE_BYTES = 64 * 1024 * 1024
    private const val END_PREFIX = "{\"end\""
    private const val TOO_LARGE_PREFIX = "{\"tooLarge\""

    /**
     * Whether [url] is under the portal's API: same scheme, host and
     * port, and a path equal to the API path or below it. A string
     * prefix would also match `https://host/api-other/...`, which is
     * not the API, so the token must not go there.
     */
    internal fun isApiUrl(apiBaseUrl: String, url: io.ktor.http.Url): Boolean {
      val base = runCatching { io.ktor.http.Url(apiBaseUrl.trimEnd('/')) }.getOrNull() ?: return false
      if (url.protocol.name != base.protocol.name || !url.host.equals(base.host, ignoreCase = true) || url.port != base.port) return false
      val basePath = base.encodedPath.trimEnd('/')
      val path = url.encodedPath
      // A dot segment can step out of the API path on the same host, so it is never the API.
      if (path.split('/').any { it == ".." || it == "." || it.equals("%2e%2e", true) || it.equals("%2e", true) }) return false
      return path == basePath || path.startsWith("$basePath/")
    }

    /** [isApiUrl] for a URL given as text; text that is not an absolute URL is not the API. */
    fun isApiUrl(apiBaseUrl: String, url: String): Boolean {
      // Ktor reads a relative string as http://localhost, so insist on an absolute URL.
      if (!url.contains("://")) return false
      val parsed = runCatching { io.ktor.http.Url(url) }.getOrNull() ?: return false
      return isApiUrl(apiBaseUrl, parsed)
    }

    /**
     * The API address for a portal URL kept in a record. The web app's own paths (`/api/portal/<rest>`, which the
     * web server forwards to the API as `<apiBaseUrl>/<rest>` but only for a browser session, never a bearer
     * token) become `<apiBaseUrl>/<rest>`; an address already on the API host stays as it is. Anything else,
     * another host included, is null: the token goes only to the portal's API.
     */
    fun portalUrl(apiBaseUrl: String, url: String): String? {
      val api = apiBaseUrl.trimEnd('/')
      val base = runCatching { io.ktor.http.Url(api) }.getOrNull() ?: return null
      val origin = "${base.protocol.name}://${base.host}:${base.port}"
      val web = "/api/portal/"
      val absolute = url.startsWith("http://") || url.startsWith("https://")
      val path: String
      if (absolute) {
        val u = runCatching { io.ktor.http.Url(url) }.getOrNull() ?: return null
        if (u.protocol != base.protocol || u.host != base.host || u.port != base.port) return null
        path = u.encodedPathAndQuery
      } else {
        if (!url.startsWith("/")) return null
        path = url
      }
      if (path.startsWith(web)) return "$api/${path.removePrefix(web)}"
      val resolved = "$origin$path"
      return if (isApiUrl(apiBaseUrl, io.ktor.http.Url(resolved))) resolved else null
    }

    val defaultJson: Json = Json {
      ignoreUnknownKeys = true
      explicitNulls = false
    }

    /** Nest error bodies are `{ statusCode, message, error }`; keep the
     *  message when it parses, fall back to the status text. */
    internal fun errorMessage(status: HttpStatusCode, body: String): String {
      val parsed = runCatching {
        defaultJson.parseToJsonElement(body)
      }.getOrNull()
      val message = (parsed as? kotlinx.serialization.json.JsonObject)?.get("message")
      val text = when (message) {
        is kotlinx.serialization.json.JsonPrimitive -> message.content
        is kotlinx.serialization.json.JsonArray -> message.joinToString("; ") {
          (it as? kotlinx.serialization.json.JsonPrimitive)?.content ?: it.toString()
        }
        else -> null
      }
      return text?.takeIf { it.isNotBlank() } ?: "${status.value} ${status.description}"
    }

    /** `GET {portalUrl}/api/portal-info`, unauthenticated. The one
     *  call made before there is a session. */
    suspend fun discover(portalUrl: String, engine: HttpClientEngine = OkHttp.create()): PortalInfo {
      val base = portalUrl.trim().trimEnd('/')
      HttpClient(engine) {
        install(ContentNegotiation) { json(defaultJson) }
        install(HttpTimeout) { requestTimeoutMillis = 15_000 }
        expectSuccess = false
        HttpResponseValidator {
          validateResponse { response ->
            if (response.status.value >= 400) {
              throw PortalError.forStatus(
                response.status.value,
                errorMessage(response.status, runCatching { response.bodyAsText() }.getOrDefault("")),
                response.headers[HttpHeaders.RetryAfter],
              )
            }
          }
        }
      }.use { client ->
        return client.get("$base/api/portal-info").body()
      }
    }
  }
}

/** What `rule-lists` answers: layer key to (name to pick list item id or null), and the org's time zone when it sent one. */
data class RuleListsAnswer(val lists: Map<String, Map<String, String?>>, val timeZone: String?)

/** A file sent as a request body, read as it goes out. */
private class FileBody(private val file: java.io.File, override val contentType: ContentType) :
  io.ktor.http.content.OutgoingContent.ReadChannelContent() {
  override val contentLength: Long = file.length()
  override fun readFrom(): io.ktor.utils.io.ByteReadChannel = file.readChannel()
}

/** What [PortalClient.checkFieldAccess] found. */
sealed interface FieldAccessCheck {
  data class Answered(val json: String) : FieldAccessCheck

  /** The portal answered that this account has no access to the collection, or that it is not there. */
  data object Refused : FieldAccessCheck

  /** Nothing usable came back, so nothing is known. */
  data object NoAnswer : FieldAccessCheck
}
