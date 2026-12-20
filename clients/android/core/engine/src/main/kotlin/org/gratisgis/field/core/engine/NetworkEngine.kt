// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.engine

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Utility network tracing on the phone: valve isolation, connected,
 * upstream, downstream, and the connectivity check.
 *
 * All of it runs in the shared field engine bundle (the same code the
 * portal runs), so this class only marshals. It owns its own
 * [FieldEngine], a second QuickJS runtime, so a load that takes seconds
 * never makes a form wait behind it, and it gives that runtime a much
 * longer evaluation budget than the 5 s the form engine allows.
 *
 * The engine holds one network. Loading another replaces it.
 */
class NetworkEngine(private val engine: FieldEngine) : AutoCloseable {

  /** Start loading a network, dropping the one held now. Follow with [add] and then [finish]. */
  suspend fun begin(key: String, config: JsonObject) {
    expectOk(
      engine.call(
        "network.begin",
        buildJsonObject {
          put("key", key)
          put("config", config)
        },
      ),
    )
  }

  /** One batch of features (`pipes`, `valves` or `structures`) for the network being loaded. */
  suspend fun add(key: String, layer: String, features: List<JsonElement>) {
    expectOk(
      engine.call(
        "network.add",
        buildJsonObject {
          put("key", key)
          put("layer", layer)
          put("features", JsonArray(features))
        },
      ),
    )
  }

  /** Build the network from everything added. */
  suspend fun finish(key: String): LoadReport = LoadReport(expectOk(engine.call("network.finish", buildJsonObject { put("key", key) })))

  /**
   * Load a network in batches. [pipes], [valves] and [structures] are
   * GeoJSON-like feature objects (`id`, `geometry`, and only the
   * properties named in [config]). Refuses a network over [maxFeatures]
   * with [NetworkTooLargeException] before anything is sent.
   */
  suspend fun load(
    key: String,
    config: JsonObject,
    pipes: List<JsonElement>,
    valves: List<JsonElement> = emptyList(),
    structures: List<JsonElement> = emptyList(),
    maxFeatures: Int = MAX_FEATURES,
    batchSize: Int = BATCH_SIZE,
  ): LoadReport {
    val total = pipes.size + valves.size + structures.size
    if (total > maxFeatures) throw NetworkTooLargeException(total, maxFeatures)
    begin(key, config)
    for ((layer, features) in listOf("pipes" to pipes, "valves" to valves, "structures" to structures)) {
      for (batch in features.chunked(batchSize)) add(key, layer, batch)
    }
    return finish(key)
  }

  /** Run a trace. [request] is the portal's trace request (`kind`, `at`, and so on). */
  suspend fun trace(key: String, request: JsonObject): JsonElement =
    expectOk(
      engine.call(
        "network.trace",
        buildJsonObject {
          put("key", key)
          put("request", request)
        },
      ),
    )

  /** The plain-words connectivity check. */
  suspend fun check(key: String, options: JsonObject? = null): JsonElement =
    expectOk(
      engine.call(
        "network.check",
        buildJsonObject {
          put("key", key)
          if (options != null) put("options", options)
        },
      ),
    )

  suspend fun unload(key: String) {
    expectOk(engine.call("network.unload", buildJsonObject { put("key", key) }))
  }

  override fun close() {
    engine.close()
  }

  /** What `network.finish` reported: the features it could not use. */
  data class LoadReport(val raw: JsonElement)

  companion object {
    /** A trace on a very large network is slower than a form check by orders of magnitude. */
    const val EVALUATION_TIMEOUT_MS = 120_000L

    /** Pipes, valves and structures together. Above this the phone says so instead of stalling. */
    const val MAX_FEATURES = 150_000

    const val BATCH_SIZE = 2_000

    /** Load a second engine instance for network work, with the long budget. */
    suspend fun fromSource(source: String, expectedSha256: String?): NetworkEngine =
      NetworkEngine(
        FieldEngine.fromSource(
          source = source,
          expectedSha256 = expectedSha256,
          evaluationTimeoutMillis = EVALUATION_TIMEOUT_MS,
        ),
      )

    private fun expectOk(r: CallResult): JsonElement = when (r) {
      is CallResult.Ok -> r.result
      is CallResult.Error -> throw NetworkEngineException(r.code, r.message)
    }
  }
}

/** The engine answered with an error (for example, no network is loaded under that key). */
class NetworkEngineException(val code: String, message: String) : RuntimeException("$code: $message")

/** The network has more features than a phone should hold. Say so plainly and let the user pick a smaller area. */
class NetworkTooLargeException(val features: Int, val limit: Int) :
  RuntimeException("This network has $features features, more than the $limit this phone can trace.")
