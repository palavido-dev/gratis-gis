// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.core.network.NetworkPackageResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class NetworkPackageLoaderTest {

  @get:Rule val tmp = TemporaryFolder()

  private class FakeSink : NetworkSink {
    val calls = mutableListOf<String>()
    override suspend fun begin(key: String, config: JsonObject) { calls += "begin:$key" }
    override suspend fun add(key: String, layer: String, features: JsonArray) { calls += "add:$layer:${features.size}" }
    override suspend fun finish(key: String) { calls += "finish:$key" }
    override suspend fun unload(key: String) { calls += "unload:$key" }
  }

  private val header = """{"header":{"stamp":"s","config":{"kind":"water","links":[]},"labelFields":{"pipes":"name"},"dismissed":["end:p1:0"]}}"""
  private val pipes = """{"layer":"pipes","features":[{"id":"p1"},{"id":"p2"}]}"""
  private val end = """{"end":{"features":2}}"""

  private fun loader(sink: NetworkSink, result: NetworkPackageResult, lines: List<String>, seenEtag: MutableList<String?> = mutableListOf()) =
    NetworkPackageLoader(tmp.root, sink, { _, etag, onLine ->
      seenEtag += etag
      lines.forEach { onLine(it) }
      result
    })

  @Test
  fun feedsTheEngineAndKeepsACopyWhenTheWholePackageArrives() = runTest {
    val sink = FakeSink()
    val r = loader(sink, NetworkPackageResult.Done("\"v1\""), listOf(header, pipes, end)).refresh("n1")
    assertTrue(r is NetworkLoad.Ready)
    r as NetworkLoad.Ready
    assertEquals("water", r.info.kind)
    assertEquals("name", r.info.pipeLabelField)
    assertEquals(listOf("end:p1:0"), r.info.dismissed)
    assertFalse(r.fromCache)
    // The engine is fed from the finished copy, once.
    assertEquals(listOf("begin:n1", "add:pipes:2", "finish:n1"), sink.calls)
  }

  @Test
  fun aNetworkOverTheCapIsDroppedAndNoCopyIsKept() = runTest {
    val sink = FakeSink()
    val l = loader(sink, NetworkPackageResult.TooLarge(10), listOf(header, pipes, """{"tooLarge":{"limit":10}}"""))
    assertEquals(NetworkLoad.TooLarge(10), l.refresh("n1"))
    assertFalse(l.hasCopy("n1"))
    assertEquals("unload:n1", sink.calls.last())
  }

  @Test
  fun tooLargeAlsoRemovesAStaleCopy() = runTest {
    loader(FakeSink(), NetworkPackageResult.Done("\"v1\""), listOf(header, pipes, end)).refresh("n1")
    val l = loader(FakeSink(), NetworkPackageResult.TooLarge(10), listOf(header, """{"tooLarge":{"limit":10}}"""))
    assertEquals(NetworkLoad.TooLarge(10), l.refresh("n1"))
    assertFalse(l.hasCopy("n1"))
  }

  @Test
  fun aServerErrorFallsBackToTheCopyAndLeavesTheEngineAlone() = runTest {
    loader(FakeSink(), NetworkPackageResult.Done("\"v1\""), listOf(header, pipes, end)).refresh("n1")
    val sink = FakeSink()
    val failing = NetworkPackageLoader(tmp.root, sink, { _, _, onLine ->
      onLine(header)
      throw org.gratisgis.field.core.network.PortalError.forStatus(503, "busy", null, null)
    })
    val r = failing.refresh("n1")
    assertTrue(r is NetworkLoad.Ready && r.fromCache)
    // Only the copy was replayed: one begin, one finish, nothing from the failed download.
    assertEquals(listOf("begin:n1", "add:pipes:2", "finish:n1"), sink.calls)
    assertFalse(java.io.File(tmp.root, "network-n1.part").exists())
  }

  @Test
  fun cancellationRemovesTheTemporaryFileAndIsPassedOn() = runTest {
    val l = NetworkPackageLoader(tmp.root, FakeSink(), { _, _, onLine ->
      onLine(header)
      throw kotlinx.coroutines.CancellationException("cancelled")
    })
    try {
      l.refresh("n1")
      org.junit.Assert.fail("expected cancellation")
    } catch (e: kotlinx.coroutines.CancellationException) {
      assertFalse(java.io.File(tmp.root, "network-n1.part").exists())
    }
  }

  @Test
  fun aDroppedDownloadFallsBackToTheCopyOnThePhone() = runTest {
    val first = FakeSink()
    loader(first, NetworkPackageResult.Done("\"v1\""), listOf(header, pipes, end)).refresh("n1")
    val sink = FakeSink()
    val seen = mutableListOf<String?>()
    val r = loader(sink, NetworkPackageResult.Incomplete, listOf(header, pipes), seen).refresh("n1")
    assertEquals("\"v1\"", seen.single())
    assertTrue(r is NetworkLoad.Ready && r.fromCache)
    assertEquals(listOf("begin:n1", "add:pipes:2", "finish:n1"), sink.calls)
  }

  @Test
  fun aDroppedDownloadWithNoCopyIsUnavailable() = runTest {
    val l = loader(FakeSink(), NetworkPackageResult.Incomplete, listOf(header, pipes))
    assertEquals(NetworkLoad.Unavailable, l.refresh("n1"))
    assertFalse(l.hasCopy("n1"))
  }

  @Test
  fun notModifiedLoadsTheCopyAndWorksWithNoConnection() = runTest {
    loader(FakeSink(), NetworkPackageResult.Done("\"v1\""), listOf(header, pipes, end)).refresh("n1")
    val sink = FakeSink()
    val r = loader(sink, NetworkPackageResult.NotModified, emptyList()).refresh("n1")
    assertTrue(r is NetworkLoad.Ready && r.fromCache)
    val offline = NetworkPackageLoader(tmp.root, FakeSink(), { _, _, _ -> NetworkPackageResult.Incomplete })
    assertNotNull(offline.loadFromCopy("n1"))
  }

  @Test
  fun aCopyThatIsAlreadyInTheEngineIsNotReplayedAgain() = runTest {
    val sink = FakeSink()
    val l2 = NetworkPackageLoader(tmp.root, sink, { _, _, onLine ->
      listOf(header, pipes, end).forEach { onLine(it) }
      NetworkPackageResult.Done("\"v1\"")
    })
    l2.refresh("n1")
    sink.calls.clear()
    val again = NetworkPackageLoader(tmp.root, sink, { _, _, _ -> NetworkPackageResult.NotModified })
    again.loadFromCopy("n1")
    again.refresh("n1")
    // Opened from the copy, then confirmed current: the engine was fed once, not twice.
    assertEquals(1, sink.calls.count { it.startsWith("begin") })
  }

  @Test
  fun lostAccessRemovesTheCopyAndSaysSo() = runTest {
    loader(FakeSink(), NetworkPackageResult.Done("\"v1\""), listOf(header, pipes, end)).refresh("n1")
    val gone = NetworkPackageLoader(tmp.root, FakeSink(), { _, _, _ ->
      throw org.gratisgis.field.core.network.PortalError.NotFound("gone")
    })
    assertEquals(NetworkLoad.NoAccess, gone.refresh("n1"))
    assertFalse(gone.hasCopy("n1"))
  }

  @Test
  fun anExpiredSignInKeepsTheCopyAndUsesIt() = runTest {
    loader(FakeSink(), NetworkPackageResult.Done("\"v1\""), listOf(header, pipes, end)).refresh("n1")
    val expired = NetworkPackageLoader(tmp.root, FakeSink(), { _, _, _ ->
      throw org.gratisgis.field.core.network.PortalError.forStatus(401, "expired", null)
    })
    val r = expired.refresh("n1")
    assertTrue(r is NetworkLoad.Ready && r.fromCache)
    assertTrue(expired.hasCopy("n1"))
  }

  @Test
  fun anExpiredSignInWithNoCopyAsksToSignInAgain() = runTest {
    val expired = NetworkPackageLoader(tmp.root, FakeSink(), { _, _, _ ->
      throw org.gratisgis.field.core.network.PortalError.forStatus(401, "expired", null)
    })
    assertEquals(NetworkLoad.SignIn, expired.refresh("n1"))
  }

  @Test
  fun noCopyMeansNothingToLoadOffline() = runTest {
    val l = NetworkPackageLoader(tmp.root, FakeSink(), { _, _, _ -> NetworkPackageResult.Incomplete })
    assertNull(l.loadFromCopy("missing"))
  }
}
