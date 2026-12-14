// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.gratisgis.field.core.location.LocationSource
import org.gratisgis.field.core.location.LocationState

/** Where the link to the receiver stands, for the Location screen. */
sealed interface LinkStatus {
  /** No receiver chosen, or the screen that wanted it is gone. */
  data object Idle : LinkStatus

  data class Connecting(val receiver: ReceiverChoice) : LinkStatus

  /** The link is open. [hasFix] is false while the receiver sends no position yet. */
  data class Connected(val receiver: ReceiverChoice, val hasFix: Boolean) : LinkStatus

  /** The link failed; the next try is [retryInMs] away. */
  data class Failed(val receiver: ReceiverChoice, val message: String, val retryInMs: Long) : LinkStatus
}

/**
 * An external GNSS receiver as a [LocationSource] (G1). It reads the
 * receiver's NMEA, has the engine turn it into fixes, and publishes the
 * latest one with the receiver's name and fix quality. When the link
 * drops it retries with a growing pause, and the composite source falls
 * back to the phone's GPS in the meantime.
 *
 * Nothing here is tied to Bluetooth or USB: the link is a
 * [GnssTransport], so tests feed it recorded logs.
 */
class ExternalGnssSource(
  private val store: ReceiverStore,
  private val transport: (ReceiverChoice) -> GnssTransport,
  private val decoder: suspend () -> NmeaDecoder,
  private val elapsedMs: () -> Long,
  private val wallMs: () -> Long,
  private val io: CoroutineDispatcher = Dispatchers.IO,
  private val retryDelaysMs: List<Long> = listOf(1_000, 2_000, 4_000, 8_000, 15_000),
) : LocationSource {

  private val _state = MutableStateFlow(LocationState())
  override val state: StateFlow<LocationState> get() = _state

  private val _link = MutableStateFlow<LinkStatus>(LinkStatus.Idle)
  val link: StateFlow<LinkStatus> get() = _link

  companion object {
    /** The failure text when a link ends on its own; the Location screen shows its translated form. */
    const val STOPPED_MESSAGE = "The receiver stopped sending."
  }

  /** The receiver chosen now, or null. */
  val choice: ReceiverChoice? get() = store.choice

  private var scope: CoroutineScope? = null
  private var job: Job? = null
  private var watching = false

  /** Bumped on every restart so an attempt that was replaced cannot write over the new one. */
  @Volatile
  private var generation = 0

  /** Pick a receiver (or null to forget it). Connects at once when something is watching. */
  @Synchronized
  fun select(choice: ReceiverChoice?) {
    store.choice = choice
    restart()
  }

  @Synchronized
  override fun start() {
    if (watching) return
    watching = true
    restart()
  }

  @Synchronized
  override fun stop() {
    if (!watching) return
    watching = false
    generation += 1
    job?.cancel()
    job = null
    scope?.cancel()
    scope = null
    _link.value = LinkStatus.Idle
    _state.update { LocationState() }
  }

  override fun refreshPermission() = Unit

  override fun nowElapsedMs(): Long = elapsedMs()

  private fun restart() {
    job?.cancel()
    job = null
    generation += 1
    _state.update { LocationState() }
    val pick = store.choice
    if (!watching || pick == null) {
      _link.value = LinkStatus.Idle
      return
    }
    val s = scope ?: CoroutineScope(SupervisorJob() + io).also { scope = it }
    val mine = generation
    job = s.launch { run(pick, mine) }
  }

  private suspend fun run(pick: ReceiverChoice, mine: Int) {
    var failures = 0
    while (currentCoroutineContext().isActive) {
      if (mine != generation) return
      _link.value = LinkStatus.Connecting(pick)
      try {
        val dec = decoder()
        dec.reset()
        withContext(io) {
          val conn = transport(pick).open(pick)
          // A blocked read ignores cancellation; closing the link is what ends it.
          val watcher = launch {
            try {
              awaitCancellation()
            } finally {
              runCatching { conn.close() }
            }
          }
          try {
            pump(pick, conn, dec, mine) { failures = 0 }
          } finally {
            watcher.cancel()
            runCatching { conn.close() }
          }
        }
        throw java.io.IOException(STOPPED_MESSAGE)
      } catch (e: CancellationException) {
        throw e
      } catch (e: Exception) {
        if (mine != generation) return
        val wait = retryDelaysMs[minOf(failures, retryDelaysMs.lastIndex)]
        failures += 1
        _state.update { it.copy(fix = null, receiver = null) }
        _link.value = LinkStatus.Failed(pick, e.message ?: e.javaClass.simpleName, wait)
        delay(wait)
      }
    }
  }

  private suspend fun pump(pick: ReceiverChoice, conn: GnssConnection, dec: NmeaDecoder, mine: Int, onData: () -> Unit) {
    val assembler = NmeaLineAssembler()
    val buffer = ByteArray(1024)
    if (mine != generation) return
    _link.value = LinkStatus.Connected(pick, hasFix = false)
    while (currentCoroutineContext().isActive && mine == generation) {
      val n = conn.read(buffer)
      if (n < 0) return
      if (n == 0) continue
      onData()
      val lines = assembler.feed(buffer, n)
      if (lines.isEmpty()) continue
      val result = dec.decode(lines, wallMs())
      val last = result.fixes.lastOrNull()
      if (mine != generation) return
      if (last != null) {
        val now = elapsedMs()
        _state.update {
          it.copy(
            fix = last.toGpsFix(now, pick.name),
            satellitesUsed = last.satellites,
            receiver = last.toReceiverInfo(pick.name, pick.kind),
          )
        }
        _link.value = LinkStatus.Connected(pick, hasFix = true)
      } else if (result.noFix > 0) {
        _link.value = LinkStatus.Connected(pick, hasFix = false)
      }
    }
  }
}
