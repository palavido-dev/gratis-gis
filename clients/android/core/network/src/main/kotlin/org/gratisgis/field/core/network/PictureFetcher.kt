// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

import io.ktor.client.HttpClient
import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.engine.okhttp.OkHttp
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.prepareGet
import io.ktor.client.statement.bodyAsChannel
import io.ktor.http.HttpHeaders
import io.ktor.utils.io.readAvailable
import java.io.ByteArrayOutputStream

/**
 * Reads a form's picture from a host that is not the portal. The client carries nothing about the person: no token,
 * no cookie, no stored sign-in, no referrer. It follows at most three redirects, each to an https address, and gives up
 * (null) on anything else: a refusal, a timeout, a redirect to http, a body past [maxBytes] or a reply that is not 2xx.
 * It never throws for a bad host, so a dead picture server cannot fail what asked.
 */
class PictureFetcher(
  engine: HttpClientEngine = OkHttp.create(),
  timeoutMs: Long = 10_000,
) : AutoCloseable {
  private val http = HttpClient(engine) {
    followRedirects = false
    expectSuccess = false
    install(HttpTimeout) {
      requestTimeoutMillis = timeoutMs
      connectTimeoutMillis = timeoutMs
      socketTimeoutMillis = timeoutMs
    }
  }

  suspend fun fetch(url: String, maxBytes: Long): ByteArray? {
    var current = url
    for (hop in 0..MAX_REDIRECTS) {
      if (!current.startsWith("https://", ignoreCase = true)) return null
      val answer: Answer = try {
        // Read as it arrives, inside `execute`, and stop at the cap: a host that sends no length cannot make the phone
        // hold more than the cap, and returning early cancels the rest of the body.
        http.prepareGet(current).execute { response ->
          val code = response.status.value
          when {
            code in 300..399 -> Answer.Redirect(response.headers[HttpHeaders.Location])
            code !in 200..299 -> Answer.Failed
            else -> {
              val declared = response.headers[HttpHeaders.ContentLength]?.toLongOrNull()
              if (declared != null && declared > maxBytes) return@execute Answer.Failed
              val out = ByteArrayOutputStream()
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
                if (out.size() > maxBytes) return@execute Answer.Failed
              }
              Answer.Body(out.toByteArray())
            }
          }
        }
      } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
      } catch (e: Exception) {
        return null
      }
      when (answer) {
        is Answer.Failed -> return null
        is Answer.Body -> return answer.bytes.takeIf { it.isNotEmpty() }
        is Answer.Redirect -> current = resolve(current, answer.location) ?: return null
      }
    }
    return null
  }

  private sealed interface Answer {
    data object Failed : Answer
    class Body(val bytes: ByteArray) : Answer
    class Redirect(val location: String?) : Answer
  }

  /** [location] against [base], as a browser would; null when there is none or it does not parse. */
  private fun resolve(base: String, location: String?): String? {
    if (location.isNullOrBlank()) return null
    return runCatching { java.net.URI(base).resolve(location.trim()).toString() }.getOrNull()
  }

  override fun close() {
    http.close()
  }

  companion object {
    const val MAX_REDIRECTS = 3
  }
}
