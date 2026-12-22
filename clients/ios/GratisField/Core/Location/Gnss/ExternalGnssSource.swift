// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import Foundation

/// An external GNSS receiver as a position source. It reads the receiver's NMEA, has the engine turn it into fixes,
/// and publishes the latest one with the receiver's name and fix quality. When the link drops it retries with a
/// growing pause, and `LocationService` falls back to the phone's GPS in the meantime. Mirrors Android's
/// `ExternalGnssSource`.
///
/// Nothing here is tied to Bluetooth: the link is a `GnssTransport`, so tests feed it recorded logs.
@MainActor
final class ExternalGnssSource: ObservableObject {
    /// The failure text when a link ends on its own; the Location screen shows its translated form (`link_stopped`).
    nonisolated static let stoppedMessage = "The receiver stopped sending."

    @Published private(set) var link: LinkStatus = .idle
    /// The latest fix since the link opened, nil before it or after it failed.
    @Published private(set) var fix: GpsFix?
    @Published private(set) var receiver: ReceiverInfo?
    @Published private(set) var satellitesUsed: Int?

    private let store: ReceiverStore
    private let transport: (ReceiverChoice) -> GnssTransport
    private let decoder: () async throws -> NmeaDecoding
    private let elapsedMs: () -> Int64
    private let wallMs: () -> Int64
    private let continuousMs: () -> Int64
    private let retryDelaysMs: [Int64]

    private var watching = false
    private var task: Task<Void, Never>?
    /// Bumped on every restart so an attempt that was replaced cannot write over the new one.
    private var generation = 0

    init(store: ReceiverStore, transport: @escaping (ReceiverChoice) -> GnssTransport, decoder: @escaping () async throws -> NmeaDecoding,
         elapsedMs: @escaping () -> Int64 = { GpsFix.nowElapsedMs() },
         wallMs: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) },
         continuousMs: @escaping () -> Int64 = { FixFreshness.continuousNowMs() },
         retryDelaysMs: [Int64] = [1_000, 2_000, 4_000, 8_000, 15_000]) {
        self.store = store
        self.transport = transport
        self.decoder = decoder
        self.elapsedMs = elapsedMs
        self.wallMs = wallMs
        self.continuousMs = continuousMs
        self.retryDelaysMs = retryDelaysMs
    }

    /// The receiver chosen now, or nil.
    var choice: ReceiverChoice? { store.choice }

    /// Pick a receiver (or nil to forget it). Connects at once when something is watching.
    func select(_ choice: ReceiverChoice?) {
        store.choice = choice
        restart()
    }

    func start() {
        if watching { return }
        watching = true
        restart()
    }

    func stop() {
        if !watching { return }
        watching = false
        generation += 1
        task?.cancel()
        task = nil
        link = .idle
        clear()
    }

    private func clear() {
        fix = nil
        receiver = nil
        satellitesUsed = nil
    }

    private func restart() {
        task?.cancel()
        task = nil
        generation += 1
        clear()
        guard watching, let pick = store.choice else {
            link = .idle
            return
        }
        let mine = generation
        task = Task { [weak self] in await self?.run(pick, mine) }
    }

    private func run(_ pick: ReceiverChoice, _ mine: Int) async {
        var failures = 0
        while !Task.isCancelled, mine == generation {
            link = .connecting(pick)
            do {
                let dec = try await decoder()
                dec.reset()
                let conn = try await transport(pick).open(pick)
                // A closed link is what ends a stream that is waiting for bytes.
                try await withTaskCancellationHandler {
                    try await pump(pick, conn, dec, mine) { failures = 0 }
                } onCancel: { conn.close() }
                conn.close()
                throw GnssLinkError(message: Self.stoppedMessage)
            } catch {
                if Task.isCancelled || mine != generation { return }
                let wait = retryDelaysMs[min(failures, retryDelaysMs.count - 1)]
                failures += 1
                fix = nil
                receiver = nil
                link = .failed(pick, message: error.localizedDescription, retryInMs: wait)
                try? await Task.sleep(nanoseconds: UInt64(wait) * 1_000_000)
            }
        }
    }

    private func pump(_ pick: ReceiverChoice, _ conn: GnssConnection, _ dec: NmeaDecoding, _ mine: Int, onData: () -> Void) async throws {
        var assembler = NmeaLineAssembler()
        var freshness = FixFreshness()
        if mine != generation { return }
        link = .connected(pick, hasFix: false)
        for try await data in conn.chunks {
            if mine != generation || Task.isCancelled { return }
            if data.isEmpty { continue }
            onData()
            let lines = assembler.feed(data)
            if lines.isEmpty { continue }
            let now = wallMs()
            let result = try await dec.decode(lines, nowMs: now)
            if mine != generation { return }
            // iOS queues Bluetooth events while the app is suspended and hands them over on return: a fix is only
            // as current as the receiver's own time says, not as the moment it arrived.
            let current = freshness.current(result.fixes, clockMs: continuousMs())
            if let last = current.last {
                fix = last.gpsFix(arrivedElapsedMs: elapsedMs(), receiverName: pick.name)
                satellitesUsed = last.satellites
                receiver = last.info(name: pick.name, connection: pick.kind)
                link = .connected(pick, hasFix: true)
            } else if result.fixes.isEmpty, result.noFix > 0 {
                link = .connected(pick, hasFix: false)
            }
        }
    }
}

/// Tells a live fix from one that sat in a queue. A fix is late when its own time is further behind the phone's clock
/// than the least lag seen on this link plus `maxLagMs`. The least lag stands in for the phone clock's error, so a
/// receiver is not rejected outright when the phone's clock is a minute out, while a burst of old sentences handed
/// over after the app was suspended is dropped. A new link starts without a reference, so a stale first batch on it
/// cannot be told apart.
///
/// The clock is a continuous one: it never steps (a clock change by the person or the network cannot make every fix
/// look late) and it keeps counting while the phone sleeps (so time spent locked shows as lag).
struct FixFreshness {
    static let maxLagMs: Int64 = 3_000

    /// Milliseconds on a clock that does not jump and counts through sleep (`mach_continuous_time`).
    static func continuousNowMs() -> Int64 { Int64(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) / 1_000_000) }

    private var leastLagMs: Int64?

    /// The fixes that are current, in order. Judged against the best lag seen so far, the batch's own included.
    mutating func current(_ fixes: [ReceiverFix], clockMs: Int64) -> [ReceiverFix] {
        guard !fixes.isEmpty else { return [] }
        let batchBest = fixes.map { clockMs - $0.fixAtMs }.min() ?? 0
        leastLagMs = min(leastLagMs ?? batchBest, batchBest)
        let limit = (leastLagMs ?? 0) + Self.maxLagMs
        return fixes.filter { clockMs - $0.fixAtMs <= limit }
    }
}
