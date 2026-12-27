// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class TrackLogTests: XCTestCase {
    private func point(_ lat: Double, _ lon: Double, at ms: Int64, acc: Double? = 3) -> TrackPoint {
        TrackPoint(lat: lat, lon: lon, altitudeM: 10, accuracyM: acc, speedMps: nil, fixAtMs: ms, source: "device")
    }

    // MARK: which fixes join a track

    func testTheFirstPointIsKept() {
        var r = TrackRecorder()
        XCTAssertTrue(r.offer(point(10, 20, at: 1_000)))
        XCTAssertEqual(r.pointCount, 1)
        XCTAssertEqual(r.distanceM, 0)
    }

    func testAPoorFixIsNotOnTheRoute() {
        var r = TrackRecorder()
        XCTAssertFalse(r.offer(point(10, 20, at: 1_000, acc: 80)))
        XCTAssertEqual(r.pointCount, 0)
        XCTAssertTrue(r.offer(point(10, 20, at: 2_000, acc: nil)), "no accuracy is not a poor one")
    }

    func testAMoveOfThreeMetresIsKeptAndSummed() {
        var r = TrackRecorder()
        _ = r.offer(point(0, 0, at: 1_000))
        // 0.00003 degrees of latitude is about 3.3 m.
        XCTAssertTrue(r.offer(point(0.00003, 0, at: 2_000)))
        XCTAssertEqual(r.pointCount, 2)
        XCTAssertEqual(r.distanceM, 3.34, accuracy: 0.05)
    }

    func testJitterWhileStandingStillAddsNoDistanceAndOnlyTheHeartbeatKeepsAPoint() {
        var r = TrackRecorder()
        _ = r.offer(point(0, 0, at: 0))
        XCTAssertFalse(r.offer(point(0.000005, 0, at: 5_000)))
        XCTAssertFalse(r.offer(point(0, 0.000005, at: 29_999)))
        XCTAssertTrue(r.offer(point(0.000005, 0, at: 30_000)), "a point every 30 s shows a pause")
        XCTAssertEqual(r.pointCount, 2)
        XCTAssertEqual(r.distanceM, 0, "jitter is not a walk")
    }

    func testAReplayedOrEarlierFixIsRefused() {
        var r = TrackRecorder()
        _ = r.offer(point(0, 0, at: 5_000))
        XCTAssertFalse(r.offer(point(0.001, 0, at: 5_000)))
        XCTAssertFalse(r.offer(point(0.001, 0, at: 4_000)))
        XCTAssertEqual(r.pointCount, 1)
    }

    func testAResumedTrackCarriesOnItsTotals() {
        var r = TrackRecorder()
        r.resume(pointCount: 4, distanceM: 100, last: point(0, 0, at: 1_000))
        XCTAssertTrue(r.offer(point(0.0001, 0, at: 2_000)))
        XCTAssertEqual(r.pointCount, 5)
        XCTAssertGreaterThan(r.distanceM, 110)
    }

    func testTheHaversineDistanceIsRight() {
        // One degree of latitude is about 111.2 km.
        XCTAssertEqual(Geo.distanceM(0, 0, 1, 0), 111_195, accuracy: 50)
        XCTAssertEqual(Geo.distanceM(33.5, -117.2, 33.5, -117.2), 0)
    }

    // MARK: a recording

    private final class MemoryStore: TrackStore {
        var name = ""
        var startedAt = ""
        var points: [TrackPoint] = []
        var endedAt: String?
        var counts: (Int, Double) = (0, 0)
        func begin(id: String, name: String, startedAt: String) async throws { self.name = name; self.startedAt = startedAt }
        func addPoint(trackId: String, point: TrackPoint) async throws { points.append(point) }
        func progress(trackId: String, pointCount: Int, distanceM: Double) async throws { counts = (pointCount, distanceM) }
        func finish(trackId: String, endedAt: String, pointCount: Int, distanceM: Double) async throws {
            self.endedAt = endedAt
            counts = (pointCount, distanceM)
        }
    }

    private func fix(_ lat: Double, at ms: Int64) -> GpsFix {
        GpsFix(lat: lat, lon: 0, accuracyM: 3, altitudeM: 5, fixAtMs: ms, elapsedMs: ms)
    }

    func testASessionStoresTheKeptPointsAndFinishesWithTheTotals() async throws {
        let store = MemoryStore()
        let s = TrackSession(id: "t1", store: store, namePrefix: "Track")
        try await s.start(startedAtMs: 1_766_361_360_000)
        XCTAssertEqual(store.name, "Track 2025-12-21 23:56 UTC")
        let a = try await s.onFix(fix(0, at: 1_000), external: false)
        let b = try await s.onFix(fix(0.000001, at: 2_000), external: false)
        let c = try await s.onFix(fix(0.0001, at: 3_000), external: true)
        XCTAssertEqual([a, b, c], [true, false, true])
        XCTAssertEqual(store.points.map(\.source), ["device", "external"])
        XCTAssertEqual(s.progress.pointCount, 2)
        try await s.finish(endedAtMs: 4_000)
        XCTAssertNotNil(store.endedAt)
        XCTAssertEqual(store.counts.0, 2)
        XCTAssertEqual(store.counts.1, Geo.distanceM(0, 0, 0.0001, 0), accuracy: 0.001)
    }

    func testTheDefaultNameIsInUtcInEveryLocale() {
        XCTAssertEqual(TrackSession.defaultName(0, prefix: "Piste"), "Piste 1970-01-01 00:00 UTC")
    }

    // MARK: GPX

    func testGpxHasTheTrackNamePointsElevationAndTime() {
        let xml = GpxWriter.write(name: "Walk & <talk>", points: [
            TrackPoint(lat: 33.5, lon: -117.25, altitudeM: 12.5, accuracyM: 3, speedMps: nil, fixAtMs: 1_000, source: "device"),
            TrackPoint(lat: 0.00095, lon: 1, altitudeM: nil, accuracyM: nil, speedMps: nil, fixAtMs: 2_500, source: "external"),
        ])
        XCTAssertTrue(xml.hasPrefix("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<gpx version=\"1.1\" creator=\"GratisGIS Field\""))
        XCTAssertTrue(xml.contains("<name>Walk &amp; &lt;talk&gt;</name>"))
        XCTAssertTrue(xml.contains("<trkpt lat=\"33.5\" lon=\"-117.25\"><ele>12.5</ele><time>1970-01-01T00:00:01.000Z</time></trkpt>"))
        XCTAssertTrue(xml.contains("<trkpt lat=\"0.00095\" lon=\"1\"><time>1970-01-01T00:00:02.500Z</time></trkpt>"), "no exponent, no elevation tag")
        XCTAssertTrue(xml.hasSuffix("</trkseg>\n  </trk>\n</gpx>\n"))
    }

    func testPlainNumbersNeverUseAnExponent() {
        XCTAssertEqual(GpxWriter.plain(0.00000095), "0.00000095")
        XCTAssertEqual(GpxWriter.plain(-0.0), "0")
        XCTAssertEqual(GpxWriter.plain(100), "100")
    }

    func testTheFileNameKeepsLettersDigitsAndDots() {
        XCTAssertEqual(Tracks.fileName("Track 2026-12-21 23:56 UTC"), "Track_2026-12-21_23_56_UTC.gpx")
    }

    // MARK: storage

    func testATrackAndItsPointsRoundTripThroughTheDatabase() async throws {
        let db = try FieldDatabase()
        let store = DatabaseTrackStore(database: db, ownerUserId: "u1", portal: "https://p.example")
        let s = TrackSession(id: "t1", store: store)
        try await s.start(startedAtMs: 1_000)
        _ = try await s.onFix(fix(0, at: 1_500), external: false)
        _ = try await s.onFix(fix(0.0002, at: 2_500), external: true)
        try await s.finish(endedAtMs: 3_000)
        let rows = try await db.tracks(userId: "u1", portal: "https://p.example")
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0].pointCount, 2)
        XCTAssertNotNil(rows[0].endedAt)
        XCTAssertEqual(rows[0].ownerUserId, "u1")
        let points = try await db.trackPoints(trackId: "t1")
        XCTAssertEqual(points.map(\.fixAtMs), [1_500, 2_500])
        let gpx = try await Tracks.gpx(database: db, id: "t1")
        XCTAssertEqual(gpx?.name, rows[0].name)
        XCTAssertEqual(gpx?.xml.components(separatedBy: "<trkpt").count, 3)
    }

    func testTracksListNewestFirstAndDeleteTakesThePointsToo() async throws {
        let db = try FieldDatabase()
        for (id, at) in [("a", Int64(1_000)), ("b", Int64(9_000_000))] {
            let s = TrackSession(id: id, store: DatabaseTrackStore(database: db, ownerUserId: "u1", portal: "p"))
            try await s.start(startedAtMs: at)
            _ = try await s.onFix(fix(0, at: at), external: false)
            try await s.finish(endedAtMs: at + 1)
        }
        let ids = try await db.tracks(userId: "u1", portal: "p").map(\.id)
        XCTAssertEqual(ids, ["b", "a"])
        try await db.deleteTrack(id: "a")
        let left = try await db.tracks(userId: "u1", portal: "p").map(\.id)
        XCTAssertEqual(left, ["b"])
        let gone = try await db.trackPoints(trackId: "a")
        XCTAssertTrue(gone.isEmpty)
    }

    func testTheCleanUpLeavesTheTrackBeingRecordedOpen() async throws {
        let db = try FieldDatabase()
        let old = TrackSession(id: "old", store: DatabaseTrackStore(database: db, ownerUserId: nil, portal: nil))
        try await old.start(startedAtMs: 1_000)
        let live = TrackSession(id: "live", store: DatabaseTrackStore(database: db, ownerUserId: nil, portal: nil))
        try await live.start(startedAtMs: 9_000)
        try await db.closeInterruptedTrack(except: "live")
        let liveRow = try await db.track(id: "live")
        let oldRow = try await db.track(id: "old")
        XCTAssertNil(liveRow?.endedAt, "the recording in progress must stay open")
        XCTAssertNotNil(oldRow?.endedAt, "the one a kill left open is closed")
    }

    func testATrackLeftOpenByAKillIsClosedAtItsLastPoint() async throws {
        let db = try FieldDatabase()
        let s = TrackSession(id: "t1", store: DatabaseTrackStore(database: db, ownerUserId: nil, portal: nil))
        try await s.start(startedAtMs: 1_000)
        _ = try await s.onFix(fix(0, at: 5_000), external: false)
        let open = try await db.unfinishedTrack()
        XCTAssertEqual(open?.id, "t1")
        try await db.closeInterruptedTrack()
        let closed = try await db.track(id: "t1")
        XCTAssertEqual(closed.flatMap { $0.endedAt }.flatMap(GpxWriter.parseInstant), 5_000)
        let none = try await db.unfinishedTrack()
        XCTAssertNil(none)
    }

    func testAPersonSeesOnlyTheirOwnTracksAndAClearTakesOnlyThose() async throws {
        let db = try FieldDatabase()
        for (id, user, portal) in [("a", "u1", "p"), ("b", "u2", "p"), ("c", "u1", "other"), ("old", nil, nil)] as [(String, String?, String?)] {
            let s = TrackSession(id: id, store: DatabaseTrackStore(database: db, ownerUserId: user, portal: portal))
            try await s.start(startedAtMs: 1_000)
            _ = try await s.onFix(fix(0, at: 1_500), external: false)
            try await s.finish(endedAtMs: 2_000)
        }
        let mine = try await db.tracks(userId: "u1", portal: "p").map(\.id)
        XCTAssertEqual(mine, ["a"])
        let theirs = try await db.tracks(userId: "u2", portal: "p").map(\.id)
        XCTAssertEqual(theirs, ["b"])
        let unowned = try await db.unownedTrackCount()
        XCTAssertEqual(unowned, 1)
        try await db.deleteTracks(userId: "u1", portal: "p")
        let after = try await db.tracks(userId: "u1", portal: "p")
        XCTAssertTrue(after.isEmpty)
        let points = try await db.trackPoints(trackId: "a")
        XCTAssertTrue(points.isEmpty)
        let others = try await db.tracks(userId: "u2", portal: "p").map(\.id)
        XCTAssertEqual(others, ["b"])
        let stillUnowned = try await db.unownedTrackCount()
        XCTAssertEqual(stillUnowned, 1, "a track with no recorded owner is never deleted by a clear")
    }

    func testWhoEndsARecording() {
        XCTAssertFalse(TrackOwnership.endsFor(owner: "u1", signedIn: "u1"), "the same person signing in again keeps it")
        XCTAssertTrue(TrackOwnership.endsFor(owner: "u1", signedIn: "u2"))
        XCTAssertFalse(TrackOwnership.endsFor(owner: nil, signedIn: "u2"))
        XCTAssertTrue(TrackOwnership.endsForClear(owner: "u1", clearedUser: "u1"))
        XCTAssertFalse(TrackOwnership.endsForClear(owner: "u2", clearedUser: "u1"))
    }
}
