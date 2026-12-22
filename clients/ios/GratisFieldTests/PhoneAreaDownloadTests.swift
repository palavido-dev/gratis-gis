// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

private func summary(_ status: String, error: String? = nil) -> OfflinePackageSummary {
    OfflinePackageSummary(id: "p", areaId: "a", basemapId: nil, basemapName: nil, kind: nil, status: status,
                          bbox: nil, minZoom: nil, maxZoom: nil, tileCount: nil, sizeBytes: nil, error: error, createdAt: nil)
}

private func row(current: String? = nil, pending: String? = nil, failure: String? = nil, failureText: String? = nil) -> OfflineAreaWithPackage {
    let area = OfflineArea(id: "a", name: "A", bbox: [0, 0, 1, 1], minZoom: 0, maxZoom: 14, refreshDays: nil, basemapIds: nil, personal: true)
    return OfflineAreaWithPackage(area: area,
                                  current: current.map { summary($0) },
                                  pending: pending.map { summary($0) },
                                  lastFailure: failure.map { summary($0, error: failureText) },
                                  extras: nil)
}

private func option(_ id: String?, bytes: Int64 = 1_000_000, allowed: Bool = true, over: Bool = false) -> OfflineEstimateOption {
    OfflineEstimateOption(basemapId: id, name: id ?? "Streets", kind: nil, allowed: allowed, reason: nil,
                          tileCount: nil, estimatedBytes: bytes, overLimit: over)
}

final class PersonalAreaBuildTests: XCTestCase {
    func testEmptyIsMissing() { XCTAssertEqual(PersonalAreaBuild.of([]), .missing) }

    func testAllReadyIsReady() {
        XCTAssertEqual(PersonalAreaBuild.of([row(current: "ready"), row(current: "ready")]), .ready)
    }

    func testPendingIsWaiting() {
        XCTAssertEqual(PersonalAreaBuild.of([row(current: "ready"), row(pending: "building")]), .waiting)
    }

    func testFailureWithNothingPendingFails() {
        XCTAssertEqual(PersonalAreaBuild.of([row(failure: "failed", failureText: "too big")]), .failed("too big"))
    }

    func testAFailedImageryMapDoesNotStopTheStreetsMap() {
        let rows = [row(current: "ready"), row(failure: "failed", failureText: "No detailed imagery here")]
        XCTAssertEqual(PersonalAreaBuild.lenient(rows), .ready)
        XCTAssertEqual(PersonalAreaBuild.failedImagery(rows), [rows[1]])
    }

    func testAFailedStreetsMapStillFailsAndABuildingMapStillWaits() {
        XCTAssertEqual(PersonalAreaBuild.lenient([row(failure: "failed", failureText: "x"), row(current: "ready")]), .failed("x"))
        XCTAssertEqual(PersonalAreaBuild.lenient([row(pending: "building"), row(failure: "failed", failureText: "x")]), .waiting)
    }

    func testRebuildWaitsEvenWhenOldFileIsReady() {
        XCTAssertEqual(PersonalAreaBuild.of([row(current: "ready", pending: "queued")], rebuilding: true), .waiting)
        XCTAssertEqual(PersonalAreaBuild.of([row(current: "ready", pending: "queued")], rebuilding: false), .ready)
    }

    func testRetryingTriesAgainThenSucceeds() async throws {
        struct Boom: Error {}
        var calls = 0
        let value = try await retrying(attempts: 3, firstPauseNanos: 1_000) { () -> Int in
            calls += 1
            if calls < 3 { throw Boom() }
            return 7
        }
        XCTAssertEqual(value, 7)
        XCTAssertEqual(calls, 3)
    }

    func testRetryingGivesUpWithLastError() async {
        struct Boom: Error {}
        var calls = 0
        do {
            _ = try await retrying(attempts: 2, firstPauseNanos: 1_000) { () -> Int in calls += 1; throw Boom() }
            XCTFail("should throw")
        } catch {
            XCTAssertTrue(error is Boom)
        }
        XCTAssertEqual(calls, 2)
    }

    func testDownloadFailureKeepsCodeWhenRecordsSaved() {
        let f = DownloadFailure(code: .mapFailed, detail: "x").withRecordsSaved()
        XCTAssertEqual(f.code, .mapFailed)
        XCTAssertEqual(f.detail, "x")
        XCTAssertTrue(f.recordsSaved)
    }
}

final class OfflineDownloadPlanTests: XCTestCase {
    func testStreetsAlwaysChosenAndImageryOnlyWhenTicked() {
        var plan = OfflineDownloadPlan()
        plan.options = [option(nil), option("img")]
        XCTAssertEqual(plan.requestedBasemapIds, [])
        XCTAssertEqual(plan.chosen.count, 1)
        plan = plan.toggled("img")
        XCTAssertEqual(plan.requestedBasemapIds, ["img"])
        XCTAssertEqual(plan.estimatedBytes, 2_000_000)
        plan = plan.toggled("img")
        XCTAssertEqual(plan.requestedBasemapIds, [])
    }

    func testDisallowedImageryCannotBeTicked() {
        var plan = OfflineDownloadPlan()
        plan.options = [option(nil), option("osm", allowed: false)]
        plan = plan.toggled("osm")
        XCTAssertTrue(plan.imageryIds.isEmpty)
        XCTAssertEqual(plan.requestedBasemapIds, [])
    }

    func testOverLimitReasons() {
        var plan = OfflineDownloadPlan()
        plan.options = [option(nil, over: true)]
        XCTAssertEqual(plan.overLimitReason, .streets)
        plan.detail = .closeUp
        XCTAssertEqual(plan.overLimitReason, .closeUp)
        plan.detail = .standard
        plan.options = [option(nil), option("img", over: true)]
        plan = plan.toggled("img")
        XCTAssertEqual(plan.overLimitReason, .imagery)
        plan.options = [option(nil), option("img")]
        XCTAssertNil(plan.overLimitReason)
    }

    func testLargeDownloadWarnsAt250MB() {
        var plan = OfflineDownloadPlan()
        plan.options = [option(nil, bytes: 249 * 1024 * 1024)]
        XCTAssertFalse(plan.largeDownload)
        plan.options = [option(nil, bytes: 250 * 1024 * 1024)]
        XCTAssertTrue(plan.largeDownload)
    }

    func testDetailZooms() {
        XCTAssertEqual(DetailChoice.standard.maxZoom, 14)
        XCTAssertEqual(DetailChoice.closeUp.maxZoom, 15)
        XCTAssertEqual(OfflineImageryDetail.forStreets(DetailChoice.standard.maxZoom), 16)
        XCTAssertEqual(OfflineImageryDetail.forStreets(DetailChoice.closeUp.maxZoom), 18)
    }
}

final class WantBoxTests: XCTestCase {
    func testTablesAndSmallLayersComeWhole() {
        XCTAssertNil(DownloadRules.wantBox(hasGeometry: false, featureCount: 900_000, have: [0, 0, 1, 1], envelope: nil, clip: [0, 0, 1, 1]))
        XCTAssertNil(DownloadRules.wantBox(hasGeometry: true, featureCount: 100, have: nil, envelope: nil, clip: [0, 0, 1, 1]))
    }

    func testUnknownCountKeepsHave() {
        XCTAssertEqual(DownloadRules.wantBox(hasGeometry: true, featureCount: nil, have: [5, 5, 6, 6], envelope: nil, clip: [0, 0, 1, 1]), [5, 5, 6, 6])
    }

    func testLargeLayerUsesClip() {
        XCTAssertEqual(DownloadRules.wantBox(hasGeometry: true, featureCount: 60_000, have: nil, envelope: nil, clip: [0, 0, 1, 1]), [0, 0, 1, 1])
    }

    func testAdjacentAndFarBoxesKeepEveryArea() {
        XCTAssertEqual(DownloadRules.wantBox(hasGeometry: true, featureCount: 60_000, have: [0, 0, 1, 1], envelope: nil, clip: [1, 0, 2, 1]), [0, 0, 2, 1])
        XCTAssertEqual(DownloadRules.wantBox(hasGeometry: true, featureCount: 60_000, have: [0, 0, 1, 1], envelope: nil, clip: [50, 50, 51, 51]), [0, 0, 51, 51])
    }
}

final class StreetsCoverageTests: XCTestCase {
    func testFullInsideAndPartlyAcrossTheEdgeAndNoneOutside() {
        let virginia = [-83.7, 36.5, -75.2, 39.5]
        XCTAssertEqual(StreetsCoverage.of([-78, 37, -77, 38], virginia), .full)
        XCTAssertEqual(StreetsCoverage.of([-76, 37, -74, 38], virginia), .partly)
        XCTAssertEqual(StreetsCoverage.of([-122.5, 37.7, -122.3, 37.9], virginia), .outside)
        XCTAssertEqual(StreetsCoverage.of([-122.5, 37.7, -122.3, 37.9], nil), .full)
    }
}

final class BuildProgressTests: XCTestCase {
    private func pkg(_ status: String, count: Int64?, done: Int64?) -> OfflinePackageSummary {
        var s = summary(status)
        s.tileCount = count
        s.tilesDone = done
        return s
    }

    private func rows(_ pairs: [(OfflinePackageSummary, Bool)]) -> [OfflineAreaWithPackage] {
        let area = OfflineArea(id: "a", name: "A", bbox: [0, 0, 1, 1], minZoom: 0, maxZoom: 14, refreshDays: nil, basemapIds: nil, personal: true)
        return pairs.map { OfflineAreaWithPackage(area: area, current: $0.1 ? nil : $0.0, pending: $0.1 ? $0.0 : nil, lastFailure: nil, extras: nil) }
    }

    func testNoNumberUntilTheTileCountIsKnown() {
        XCTAssertNil(PersonalAreaBuild.progress(rows([(pkg("queued", count: nil, done: nil), true)])))
        XCTAssertNil(PersonalAreaBuild.progress(rows([(pkg("queued", count: 100, done: nil), true)])))
    }

    func testFinishedMapCountsAsDoneAndNeverReaches100() {
        let both = rows([(pkg("ready", count: 100, done: nil), false), (pkg("building", count: 100, done: 50), true)])
        XCTAssertEqual(PersonalAreaBuild.progress(both)?.percent, 75)
        XCTAssertEqual(PersonalAreaBuild.progress(rows([(pkg("building", count: 100, done: 100), true)]))?.percent, 99)
    }

    func testBuildThatReportsNoTilesDoneShowsNoNumber() {
        XCTAssertNil(PersonalAreaBuild.progress(rows([(pkg("building", count: 100, done: nil), true)])))
    }

    func testTimeLeftComesFromTheRateBetweenPolls() {
        var eta = BuildEta()
        func p(_ done: Int64) -> BuildProgress? { PersonalAreaBuild.progress(rows([(pkg("building", count: 1000, done: done), true)])) }
        XCTAssertNil(eta.update(p(0), elapsed: 60))
        XCTAssertNil(eta.update(p(100), elapsed: 120))
        XCTAssertNil(eta.update(p(150), elapsed: 125))
        XCTAssertEqual(eta.update(p(250), elapsed: 140), 100)
    }
}
