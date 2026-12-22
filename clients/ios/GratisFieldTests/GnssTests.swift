// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import XCTest
@testable import GratisField

/// 2026-12-03 10:16:00 UTC, a minute into the recorded walk log (the value Android's tests use).
private let walkNowMs: Int64 = 1_796_292_960_000

private func nmea(_ name: String) throws -> Data {
    let dir = try XCTUnwrap(Bundle(for: EngineTests.self).url(forResource: "nmea", withExtension: nil), "nmea folder not in test bundle")
    return try Data(contentsOf: dir.appendingPathComponent(name))
}

private func nmeaLines(_ name: String) throws -> [String] {
    String(decoding: try nmea(name), as: UTF8.self).split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
}

final class NmeaLineAssemblerTests: XCTestCase {
    func testALineSplitAcrossReadsIsJoined() {
        var a = NmeaLineAssembler()
        XCTAssertEqual(a.feed(Data("$GNGGA,1015".utf8)), [])
        XCTAssertEqual(a.feed(Data("00.00,A*5A\r\n$GNRM".utf8)), ["$GNGGA,101500.00,A*5A"])
        XCTAssertEqual(a.feed(Data("C,x\n".utf8)), ["$GNRMC,x"])
    }

    func testEitherLineEndWorksAndEmptyLinesAreDropped() {
        var a = NmeaLineAssembler()
        XCTAssertEqual(a.feed(Data("one\ntwo\r\n\r\n\nthree\n".utf8)), ["one", "two", "three"])
    }

    func testBinaryGarbageDoesNotFailAndANoisyPortCannotGrowForever() {
        var a = NmeaLineAssembler(maxPending: 100)
        _ = a.feed(Data([0xB5, 0x62, 0xFF, 0x00, 0x0A]))
        _ = a.feed(Data(repeating: 0x41, count: 1000))
        XCTAssertEqual(a.feed(Data("\nok\n".utf8)).last, "ok")
    }
}

@MainActor
final class GnssDecodeTests: XCTestCase {
    private func decoder() throws -> EngineNmeaDecoder {
        EngineNmeaDecoder(engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self)))
    }

    func testAnRtkLogGivesTheReceiversOwnAccuracyAndDetails() async throws {
        let r = try await decoder().decode(try nmeaLines("rtk-fixed.nmea"), nowMs: walkNowMs)
        XCTAssertEqual(r.fixes.map(\.fixType), [5, 5, 5] + Array(repeating: 4, count: 12))
        let fix = try XCTUnwrap(r.fixes.last)
        XCTAssertTrue(fix.accuracyFromReceiver)
        XCTAssertEqual(fix.accuracyM, 0.02, accuracy: 1e-6)
        XCTAssertEqual(fix.stationId, "0042")
        XCTAssertEqual(fix.correctionAgeS, 1.0)
        let gps = fix.gpsFix(arrivedElapsedMs: 5, receiverName: "R10")
        XCTAssertEqual(gps.gnss?.receiver, "R10")
        XCTAssertEqual(gps.gnss?.fixTypeLabel, "RTK fixed")
        XCTAssertEqual(gps.satellitesUsed, 18)
        XCTAssertEqual(gps.elapsedMs, 5)
    }

    func testAWalkGivesAFixASecondAndDropsTheBadChecksum() async throws {
        let r = try await decoder().decode(try nmeaLines("walk-gps.nmea"), nowMs: walkNowMs)
        XCTAssertEqual(r.fixes.count, 40)
        XCTAssertEqual(r.rejected, 1)
        XCTAssertEqual(r.fixes.last!.fixAtMs - r.fixes.first!.fixAtMs, 39_000)
    }

    func testSignalLossIsCountedAndTheFixComesBack() async throws {
        let r = try await decoder().decode(try nmeaLines("signal-loss.nmea"), nowMs: walkNowMs)
        XCTAssertEqual(r.noFix, 6)
        XCTAssertEqual(r.fixes.last?.fixType, 2)
    }

    func testStateCarriesBetweenBatches() async throws {
        let lines = try nmeaLines("rtk-fixed.nmea")
        let whole = try await decoder().decode(lines, nowMs: walkNowMs).fixes
        let d = try decoder()
        var pieces: [ReceiverFix] = []
        var i = 0
        while i < lines.count {
            pieces += try await d.decode(Array(lines[i..<min(i + 7, lines.count)]), nowMs: walkNowMs).fixes
            i += 7
        }
        XCTAssertEqual(whole, pieces)
    }
}

/// A link the test feeds by hand, so it can change the clock between two pieces of one log.
private final class HandConnection: GnssConnection {
    let chunks: AsyncThrowingStream<Data, Error>
    private let cont: AsyncThrowingStream<Data, Error>.Continuation

    init() {
        var c: AsyncThrowingStream<Data, Error>.Continuation!
        chunks = AsyncThrowingStream { c = $0 }
        cont = c
    }

    func send(_ data: Data) { cont.yield(data) }
    func close() { cont.finish() }
}

/// A receiver that is a recorded log: serves the bytes in small uneven reads, then stays quiet until closed.
private final class LogConnection: GnssConnection {
    let chunks: AsyncThrowingStream<Data, Error>
    private let cont: AsyncThrowingStream<Data, Error>.Continuation

    init(_ bytes: Data, chunk: Int = 61, thenEnd: Bool = false) {
        var c: AsyncThrowingStream<Data, Error>.Continuation!
        chunks = AsyncThrowingStream { c = $0 }
        cont = c
        var at = 0
        while at < bytes.count {
            cont.yield(bytes.subdata(in: at..<min(at + chunk, bytes.count)))
            at += chunk
        }
        if thenEnd { cont.finish() }
    }

    func close() { cont.finish() }
}

private struct LogTransport: GnssTransport {
    var make: (ReceiverChoice) throws -> GnssConnection
    func open(_ choice: ReceiverChoice) async throws -> GnssConnection { try make(choice) }
}

private final class MemoryStore: ReceiverStore {
    var choice: ReceiverChoice?
    init(_ choice: ReceiverChoice? = nil) { self.choice = choice }
}

@MainActor
final class ExternalGnssSourceTests: XCTestCase {
    private let pick = ReceiverChoice(kind: .bluetooth, address: "6F1C0B2E-0000-0000-0000-000000000001", name: "Arrow Gold")

    private func source(_ store: ReceiverStore? = nil, _ connect: @escaping (ReceiverChoice) throws -> GnssConnection) throws -> ExternalGnssSource {
        let engine = try FieldEngine.load(from: Bundle(for: FieldEngine.self))
        return ExternalGnssSource(store: store ?? MemoryStore(pick), transport: { _ in LogTransport(make: connect) },
                                  decoder: { EngineNmeaDecoder(engine: engine) },
                                  elapsedMs: { 50_000 }, wallMs: { walkNowMs }, retryDelaysMs: [20])
    }

    /// Wait until `condition` holds, up to 20 seconds.
    private func until(_ what: String, _ condition: () -> Bool) async throws {
        let end = Date().addingTimeInterval(20)
        while !condition() {
            if Date() > end { XCTFail("timed out waiting for \(what)"); return }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
    }

    func testARecordedRtkLogBecomesThePositionWithTheReceiversName() async throws {
        let bytes = try nmea("rtk-fixed.nmea")
        let s = try source { _ in LogConnection(bytes) }
        s.start()
        try await until("the last fix") { s.fix?.fixAtMs == 1_796_292_914_000 }
        XCTAssertEqual(s.fix?.accuracyM ?? 0, 0.02, accuracy: 1e-6)
        XCTAssertEqual(s.satellitesUsed, 18)
        XCTAssertEqual(s.receiver?.name, "Arrow Gold")
        XCTAssertEqual(s.receiver?.connection, .bluetooth)
        XCTAssertEqual(s.receiver?.fixType, 4)
        XCTAssertEqual(s.fix?.elapsedMs, 50_000)
        XCTAssertEqual(s.link, .connected(pick, hasFix: true))
        s.stop()
    }

    func testNothingConnectsUntilSomethingWatchesAndStoppingClearsThePosition() async throws {
        var opens = 0
        let bytes = try nmea("walk-gps.nmea")
        let s = try source { _ in opens += 1; return LogConnection(bytes, chunk: 200) }
        XCTAssertEqual(s.link, .idle)
        XCTAssertEqual(opens, 0)
        s.start()
        try await until("a fix") { s.fix != nil }
        s.stop()
        XCTAssertEqual(s.link, .idle)
        XCTAssertNil(s.fix)
    }

    func testAFailedLinkSaysWhyAndTriesAgain() async throws {
        var attempts = 0
        let bytes = try nmea("rtk-fixed.nmea")
        let s = try source { _ in
            attempts += 1
            if attempts == 1 { throw GnssLinkError(message: "Bluetooth is off.") }
            return LogConnection(bytes, chunk: 500)
        }
        s.start()
        try await until("the failure") { if case .failed = s.link { return true } else { return false } }
        XCTAssertEqual(s.link, .failed(pick, message: "Bluetooth is off.", retryInMs: 20))
        try await until("a fix after the retry") { s.fix != nil }
        XCTAssertGreaterThanOrEqual(attempts, 2)
        s.stop()
    }

    func testALinkThatEndsOnItsOwnIsAFailureAndReconnects() async throws {
        var attempts = 0
        let bytes = try nmea("rtk-fixed.nmea")
        let s = try source { _ in attempts += 1; return LogConnection(bytes, chunk: 500, thenEnd: true) }
        s.start()
        try await until("a second attempt") { attempts >= 2 }
        s.stop()
    }

    func testConnectedButNoSkyIsNotAPosition() async throws {
        // Only the quality-0 stretch of the signal-loss log.
        let noSky = try nmeaLines("signal-loss.nmea").filter { $0.contains(",0,00,99.99") || $0.contains(",V,") }
        let bytes = Data((noSky.joined(separator: "\r\n") + "\r\n").utf8)
        let s = try source { _ in LogConnection(bytes, chunk: 100) }
        s.start()
        try await until("connected without a fix") { s.link == .connected(self.pick, hasFix: false) }
        XCTAssertNil(s.fix)
        s.stop()
    }

    func testChoosingAReceiverWhileWatchingConnectsAndForgettingItDisconnects() async throws {
        let store = MemoryStore()
        let bytes = try nmea("rtk-fixed.nmea")
        let s = try source(store) { _ in LogConnection(bytes) }
        s.start()
        XCTAssertEqual(s.link, .idle)
        s.select(pick)
        XCTAssertEqual(store.choice, pick)
        try await until("a fix") { s.fix != nil }
        s.select(nil)
        XCTAssertNil(store.choice)
        XCTAssertEqual(s.link, .idle)
        XCTAssertNil(s.fix)
        s.stop()
    }

    func testAStepOfThePhonesWallClockDoesNotMakeEveryFixLate() async throws {
        let all = try nmeaLines("rtk-fixed.nmea")
        let hand = HandConnection()
        let engine = try FieldEngine.load(from: Bundle(for: FieldEngine.self))
        var wall = walkNowMs
        let s = ExternalGnssSource(store: MemoryStore(pick), transport: { _ in LogTransport { _ in hand } },
                                   decoder: { EngineNmeaDecoder(engine: engine) },
                                   elapsedMs: { 50_000 }, wallMs: { wall }, continuousMs: { 1_000_000 }, retryDelaysMs: [20])
        func text(_ lines: ArraySlice<String>) -> Data { Data((lines.joined(separator: "\r\n") + "\r\n").utf8) }
        s.start()
        hand.send(text(all[0..<8]))
        try await until("the first fixes") { s.fix != nil }
        let before = s.fix?.fixAtMs
        // The person (or the network) sets the phone clock an hour ahead in the middle of the link.
        wall += 3_600_000
        hand.send(text(all[8...]))
        try await until("the fix after the step") { s.fix?.fixAtMs == 1_796_292_914_000 }
        XCTAssertNotEqual(before, s.fix?.fixAtMs)
        s.stop()
    }

    func testThePickIsKeptBetweenLaunches() {
        let defaults = UserDefaults(suiteName: "gnss-store-\(UUID().uuidString)")!
        let store = DefaultsReceiverStore(defaults: defaults)
        XCTAssertNil(store.choice)
        store.choice = pick
        XCTAssertEqual(DefaultsReceiverStore(defaults: defaults).choice, pick)
        store.choice = nil
        XCTAssertNil(DefaultsReceiverStore(defaults: defaults).choice)
    }
}

@MainActor
final class GnssLocationMergeTests: XCTestCase {
    private func fix(_ acc: Double, at: Int64, gnss: GnssDetails? = nil) -> GpsFix {
        GpsFix(lat: 1, lon: 2, accuracyM: acc, fixAtMs: 1, elapsedMs: at, gnss: gnss)
    }
    private let info = ReceiverInfo(name: "Arrow Gold", connection: .bluetooth, fixType: 4)

    func testAFreshReceiverFixBeatsThePhoneAndAStaleOneFallsBack() {
        let phone = fix(5, at: 9_000), rx = fix(0.02, at: 10_000)
        let fresh = LocationService.merge(device: phone, external: rx, receiver: info, nowElapsedMs: 12_000)
        XCTAssertEqual(fresh.fix, rx)
        XCTAssertEqual(fresh.receiver, info)
        let stale = LocationService.merge(device: phone, external: rx, receiver: info, nowElapsedMs: 15_001)
        XCTAssertEqual(stale.fix, phone)
        XCTAssertNil(stale.receiver)
        XCTAssertNil(LocationService.merge(device: nil, external: nil, receiver: nil, nowElapsedMs: 1).fix)
    }

    func testAReceiverFixCarriesItsDetailsIntoTheEngineStampAndAPhoneFixDoesNot() {
        let details = GnssDetails(receiver: "Arrow Gold", fixType: 4, fixTypeLabel: "RTK fixed", satellites: 18, stationId: "0042")
        let rx = fix(0.02, at: 1, gnss: details)
        XCTAssertEqual(rx.engineJSON["gnss"]?["receiver"]?.stringValue, "Arrow Gold")
        XCTAssertNil(rx.engineJSON["sourceType"])
        XCTAssertEqual(GpsFix(engineJSON: rx.engineJSON)?.gnss, details, "a held draft keeps the receiver's figures")
        let phone = fix(5, at: 1)
        XCTAssertEqual(phone.engineJSON["sourceType"]?.stringValue, "device-gnss")
        XCTAssertNil(phone.engineJSON["gnss"])
    }

    func testTheServiceReportsTheReceiverAndLocationGrantedWhileItFlows() async throws {
        let engine = try FieldEngine.load(from: Bundle(for: FieldEngine.self))
        let bytes = try nmea("rtk-fixed.nmea")
        let source = ExternalGnssSource(store: MemoryStore(ReceiverChoice(kind: .bluetooth, address: "x", name: "R10")),
                                        transport: { _ in LogTransport { _ in LogConnection(bytes) } },
                                        decoder: { EngineNmeaDecoder(engine: engine) },
                                        // The log's fixes are stamped as just arrived.
                                        elapsedMs: { GpsFix.nowElapsedMs() }, wallMs: { walkNowMs })
        let service = LocationService()
        service.attach(external: source)
        let hold = service.hold()
        defer { hold.release() }
        let end = Date().addingTimeInterval(20)
        while service.receiver == nil, Date() < end { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertEqual(service.receiver?.name, "R10")
        XCTAssertEqual(service.permission, .granted)
        XCTAssertEqual(service.fix?.gnss?.receiver, "R10")
        XCTAssertEqual(service.fix?.accuracyM ?? 0, 0.02, accuracy: 1e-6)
    }
}

final class FixFreshnessTests: XCTestCase {
    private func rx(at: Int64) -> ReceiverFix {
        ReceiverFix(json: .object(["lat": .number(1), "lon": .number(2), "fixType": .number(1), "accuracyM": .number(3),
                                   "fixAt": .number(Double(at))]))!
    }

    func testAFixThatSatInAQueueIsDropped() {
        var f = FixFreshness()
        let now: Int64 = 1_000_000
        XCTAssertEqual(f.current([rx(at: now - 500)], clockMs: now).count, 1, "a live fix sets the reference")
        // After an unlock the phone hands over sentences from a minute ago.
        XCTAssertEqual(f.current([rx(at: now + 10_000 - 60_000), rx(at: now + 10_000 - 59_000)], clockMs: now + 10_000), [])
        XCTAssertEqual(f.current([rx(at: now + 20_000 - 400)], clockMs: now + 20_000).count, 1, "live fixes come back at once")
    }

    func testAnOldFirstSentenceInABatchIsDroppedButTheNewestStays() {
        var f = FixFreshness()
        let now: Int64 = 1_000_000
        let kept = f.current([rx(at: now - 30_000), rx(at: now - 29_000), rx(at: now - 400)], clockMs: now)
        XCTAssertEqual(kept.map(\.fixAtMs), [now - 400])
    }

    func testAPhoneClockThatIsOffDoesNotRejectAGoodReceiver() {
        var f = FixFreshness()
        let now: Int64 = 5_000_000
        // The phone's clock runs two minutes ahead of the receiver's.
        for i in 0..<5 {
            let t = now + Int64(i) * 1_000
            XCTAssertEqual(f.current([rx(at: t - 120_000)], clockMs: t).count, 1)
        }
    }

    func testAFixWithinTheLagAllowanceIsKept() {
        var f = FixFreshness()
        XCTAssertEqual(f.current([rx(at: 1_000_000 - 400)], clockMs: 1_000_000).count, 1)
        XCTAssertEqual(f.current([rx(at: 2_000_000 - 2_900)], clockMs: 2_000_000).count, 1)
        XCTAssertEqual(f.current([rx(at: 3_000_000 - 3_500)], clockMs: 3_000_000).count, 0)
    }
}
