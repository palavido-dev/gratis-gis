// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import XCTest
@testable import GratisField

@MainActor
private final class FakeSource: FixSource {
    var permission: LocationPermission = .granted
    private let subject = CurrentValueSubject<GpsFix?, Never>(nil)
    var fix: GpsFix? { subject.value }
    var fixes: AnyPublisher<GpsFix?, Never> { subject.eraseToAnyPublisher() }
    func send(_ f: GpsFix?) { subject.send(f) }
}

private struct FakeRules: GpsRuling {
    /// The requirement this fake enforces, as the engine's `gps.accuracy` would with only a collection setting.
    var requiredM: Double?
    func judge(accuracyM: Double?, collectionM: Double?, userM: Double?) async throws -> FixVerdict {
        let required = [collectionM, userM].compactMap { $0 }.min() ?? requiredM
        guard let required else { return .noRequirement }
        let bad = accuracyM.map { $0 > required } ?? true
        return FixVerdict(requiredM: required, ok: !bad, flag: bad)
    }
    func stampGps(fields: JSONValue, properties: JSONObject, geometry: JSONValue?, fix: GpsFix?, requiredAccuracyM: Double?) async throws -> JSONObject { properties }
}

private struct FakeGeometry: GeometryChecking {
    var problems: [GeometryProblem] = []
    func validate(_ geometry: JSONValue, kind: GeometryKind) async throws -> [GeometryProblem] { problems }
}

@MainActor
final class CaptureModelTests: XCTestCase {
    private let pointLayer = CaptureTemplate(dataLayerId: "d", layerKey: "pts", label: "Points", kind: .point)
    private let lineLayer = CaptureTemplate(dataLayerId: "d", layerKey: "ln", label: "Lines", kind: .line)

    private func fix(_ acc: Double, at: Int64? = nil) -> GpsFix {
        let now = GpsFix.nowElapsedMs()
        return GpsFix(lat: 33.5, lon: -117.2, accuracyM: acc, fixAtMs: 1, elapsedMs: at ?? now)
    }

    private func make(_ source: FakeSource, problems: [GeometryProblem] = [], collectionM: Double? = nil,
                      placed: @escaping (PlacedFeature) -> Void = { _ in }) async -> CaptureModel {
        let m = CaptureModel(source: source, rules: FakeRules(requiredM: collectionM), geometry: FakeGeometry(problems: problems), onPlaced: placed)
        m.setTemplates([pointLayer, lineLayer])
        await m.setRequirement(collectionM: collectionM, userM: nil)
        return m
    }

    /// Wait for the model's own task (the engine calls) to settle.
    private func settle(_ m: CaptureModel) async {
        for _ in 0..<100 where m.busy { try? await Task.sleep(nanoseconds: 10_000_000) }
    }

    func testOneLayerGoesStraightToPlacingAndSeveralAskFirst() async {
        let m = await make(FakeSource())
        m.start()
        XCTAssertEqual(m.phase, .pickTemplate)
        m.setTemplates([pointLayer])
        m.cancel()
        m.start()
        XCTAssertEqual(m.phase, .placing)
        XCTAssertEqual(m.template, pointLayer)
    }

    func testAPointAtTheCrosshairIsPlacedByHandWithNoFix() async {
        var got: PlacedFeature?
        let src = FakeSource()
        src.send(fix(50))
        let m = await make(src, collectionM: 5) { got = $0 }
        m.choose(pointLayer)
        m.placeAtCrosshair(LatLon(lat: 1, lon: 2))
        await settle(m)
        XCTAssertNil(m.accuracyWarning, "a hand-placed point is never judged")
        XCTAssertNotNil(got)
        XCTAssertNil(got?.fix)
        XCTAssertEqual(m.phase, .idle)
    }

    func testAPointAtALooseFixAsksBeforeCapturingAndCaptureAnywayGoesThrough() async {
        var got: PlacedFeature?
        let src = FakeSource()
        src.send(fix(12))
        let m = await make(src, collectionM: 5) { got = $0 }
        m.choose(pointLayer)
        m.placeAtFix()
        await settle(m)
        XCTAssertEqual(m.accuracyWarning?.requiredM, 5)
        XCTAssertNil(got)
        m.captureAnyway()
        await settle(m)
        XCTAssertEqual(got?.fix?.accuracyM, 12)
        XCTAssertEqual(m.phase, .idle)
    }

    func testWaitingForABetterFixClearsThePointAndTheWarning() async {
        let src = FakeSource()
        src.send(fix(12))
        let m = await make(src, collectionM: 5)
        m.choose(pointLayer)
        m.placeAtFix()
        await settle(m)
        m.waitForBetterFix()
        XCTAssertNil(m.accuracyWarning)
        XCTAssertTrue(m.vertices.isEmpty)
        XCTAssertEqual(m.phase, .placing)
    }

    func testAFineFixIsCapturedStraightAway() async {
        var got: PlacedFeature?
        let src = FakeSource()
        src.send(fix(3))
        let m = await make(src, collectionM: 5) { got = $0 }
        m.choose(pointLayer)
        m.placeAtFix()
        await settle(m)
        XCTAssertNil(m.accuracyWarning)
        XCTAssertEqual(got?.fix?.accuracyM, 3)
    }

    func testNoFreshFixSaysSoAndPlacesNothing() async {
        let src = FakeSource()
        let m = await make(src)
        m.choose(pointLayer)
        m.placeAtFix()
        XCTAssertEqual(m.notice, .noFix)
        src.send(fix(3, at: GpsFix.nowElapsedMs() - 60_000))
        m.placeAtFix()
        XCTAssertEqual(m.notice, .noFix, "a fix older than ten seconds is stale")
        src.permission = .denied
        src.send(fix(3))
        m.placeAtFix()
        XCTAssertEqual(m.notice, .noFix)
        src.permission = .approximateOnly
        m.placeAtFix()
        XCTAssertEqual(m.notice, .noFix, "Precise Off never places a feature")
        XCTAssertTrue(m.vertices.isEmpty)
        XCTAssertTrue(m.vertices.isEmpty)
    }

    func testALineCollectsVerticesUndoesThemAndFinishesThroughTheEngine() async {
        var got: PlacedFeature?
        let m = await make(FakeSource()) { got = $0 }
        m.choose(lineLayer)
        m.placeAtCrosshair(LatLon(lat: 1, lon: 1))
        m.placeAtCrosshair(LatLon(lat: 1, lon: 2))
        m.placeAtCrosshair(LatLon(lat: 1, lon: 3))
        m.undo()
        XCTAssertEqual(m.vertices.count, 2)
        m.finish()
        await settle(m)
        XCTAssertEqual(Geometries.vertices(of: got?.geometry).count, 2)
        XCTAssertEqual(m.phase, .idle)
    }

    func testAShapeTheEngineRefusesStaysForTheCorrection() async {
        var got: PlacedFeature?
        let m = await make(FakeSource(), problems: [GeometryProblem(code: "too-few-vertices", need: 2, have: 1)]) { got = $0 }
        m.choose(lineLayer)
        m.placeAtCrosshair(LatLon(lat: 1, lon: 1))
        m.finish()
        await settle(m)
        XCTAssertNil(got)
        XCTAssertEqual(m.problems.first?.code, "too-few-vertices")
        XCTAssertEqual(m.phase, .placing)
        XCTAssertEqual(m.vertices.count, 1, "the vertices are kept so the person can fix them")
    }

    func testAveragingCountsFixesUntilTheTargetThenPlacesTheMean() async {
        var got: PlacedFeature?
        let src = FakeSource()
        src.send(fix(3))
        let m = await make(src, collectionM: 5) { got = $0 }
        m.averageEnabled = true
        m.choose(pointLayer)
        m.placeAtFix()
        XCTAssertEqual(m.averaging?.target, 10)
        let base = GpsFix.nowElapsedMs()
        for i in 0..<10 { src.send(fix(3, at: base + Int64(i))) }
        await settle(m)
        XCTAssertNotNil(got)
        XCTAssertNil(m.averaging)
        XCTAssertEqual(got?.fix?.accuracyM ?? 0, 3, accuracy: 1e-9)
    }

    func testAcceptNowWithNothingCountedTakesTheCurrentFixAndStillAsks() async {
        let src = FakeSource()
        src.send(fix(30))
        let m = await make(src, collectionM: 5)
        m.averageEnabled = true
        m.choose(pointLayer)
        m.placeAtFix()
        m.acceptAverage()
        await settle(m)
        XCTAssertEqual(m.accuracyWarning?.fix.accuracyM, 30)
    }

    func testTheAverageRejectsFixesWorseThanTheRequirementElseTen() async {
        let src = FakeSource()
        let strict = await make(src, collectionM: 5)
        XCTAssertEqual(strict.rejectLimitM, 5)
        let none = await make(src)
        XCTAssertEqual(none.rejectLimitM, 10)
    }

    func testSwitchingCollectionUnderAHalfPlacedFeatureStartsOver() async {
        let m = await make(FakeSource())
        m.choose(lineLayer)
        m.placeAtCrosshair(LatLon(lat: 1, lon: 1))
        m.setTemplates([pointLayer])
        XCTAssertEqual(m.phase, .idle)
        XCTAssertTrue(m.vertices.isEmpty)
    }

    // MARK: confirm location after capture

    func testWithConfirmLocationAFixPointWaitsAndSaveKeepsTheFix() async {
        var got: PlacedFeature?
        let src = FakeSource()
        src.send(fix(3))
        let m = await make(src) { got = $0 }
        m.confirmLocation = true
        m.choose(pointLayer)
        m.placeAtFix()
        await settle(m)
        XCTAssertTrue(m.confirming)
        XCTAssertNil(got)
        m.confirmSave()
        await settle(m)
        XCTAssertNotNil(got)
        XCTAssertEqual(got?.fix?.accuracyM, 3)
        XCTAssertFalse(m.confirming)
        XCTAssertEqual(m.phase, .idle)
    }

    func testANudgedPointIsHandPlacedSoItCarriesNoFix() async {
        var got: PlacedFeature?
        let src = FakeSource()
        src.send(fix(3))
        let m = await make(src) { got = $0 }
        m.confirmLocation = true
        m.choose(pointLayer)
        m.placeAtFix()
        await settle(m)
        m.confirmMove(to: LatLon(lat: 1, lon: 2))
        XCTAssertEqual(m.vertices, [LatLon(lat: 1, lon: 2)])
        XCTAssertTrue(m.confirming)
        m.confirmSave()
        await settle(m)
        XCTAssertNotNil(got)
        XCTAssertNil(got?.fix)
    }

    func testDiscardingTheConfirmGoesBackToPlacingWithNoPoint() async {
        let src = FakeSource()
        src.send(fix(3))
        let m = await make(src)
        m.confirmLocation = true
        m.choose(pointLayer)
        m.placeAtFix()
        await settle(m)
        m.confirmDiscard()
        XCTAssertFalse(m.confirming)
        XCTAssertEqual(m.vertices, [])
        XCTAssertEqual(m.phase, .placing)
    }

    func testAPointAtTheCrosshairOrWithTheSettingOffIsNotAskedAbout() async {
        var got: [PlacedFeature] = []
        let src = FakeSource()
        src.send(fix(3))
        let m = await make(src) { got.append($0) }
        m.choose(pointLayer)
        m.placeAtFix()
        await settle(m)
        XCTAssertEqual(got.count, 1, "off by default")
        m.confirmLocation = true
        m.choose(pointLayer)
        m.placeAtCrosshair(LatLon(lat: 1, lon: 2))
        await settle(m)
        XCTAssertEqual(got.count, 2, "hand placement is not confirmed")
    }


    // MARK: an unfinished shape left by a closed app

    private final class MemoryCheckpoints: PlacementCheckpoints {
        var saved: PlacementCheckpoint?
        func save(_ checkpoint: PlacementCheckpoint?) async { saved = checkpoint }
        func load() async -> PlacementCheckpoint? { saved }
    }

    private func settleWrites() async { try? await Task.sleep(nanoseconds: 50_000_000) }

    func testAShapeBeingDrawnIsSavedAndGoneOnceFinishedOrCancelled() async {
        let store = MemoryCheckpoints()
        let m = CaptureModel(source: FakeSource(), rules: FakeRules(requiredM: nil), geometry: FakeGeometry(), checkpoints: store, onPlaced: { _ in })
        m.setCollection(id: "c1", name: "Streets")
        m.setTemplates([pointLayer, lineLayer])
        m.choose(lineLayer)
        m.placeAtCrosshair(LatLon(lat: 1, lon: 2))
        m.placeAtCrosshair(LatLon(lat: 1, lon: 3))
        await settleWrites()
        XCTAssertEqual(store.saved?.vertices.count, 2)
        XCTAssertEqual(store.saved?.collectionId, "c1")
        XCTAssertEqual(store.saved?.templateId, lineLayer.id)
        m.cancel()
        await settleWrites()
        XCTAssertNil(store.saved)
    }

    func testAPointIsNeverSaved() async {
        let store = MemoryCheckpoints()
        let m = CaptureModel(source: FakeSource(), rules: FakeRules(requiredM: nil), geometry: FakeGeometry(), checkpoints: store, onPlaced: { _ in })
        m.setTemplates([pointLayer])
        m.choose(pointLayer)
        m.placeAtCrosshair(LatLon(lat: 1, lon: 2))
        await settleWrites()
        XCTAssertNil(store.saved)
    }

    func testResumingKeepsEveryVertexAndDiscardingForgetsTheShape() async {
        let store = MemoryCheckpoints()
        store.saved = PlacementCheckpoint(templateId: lineLayer.id, vertices: [LatLon(lat: 1, lon: 2), LatLon(lat: 3, lon: 4)],
                                          streamed: true, collectionId: "c1", collectionName: "Streets")
        let m = CaptureModel(source: FakeSource(), rules: FakeRules(requiredM: nil), geometry: FakeGeometry(), checkpoints: store, onPlaced: { _ in })
        m.setCollection(id: "c1", name: "Streets")
        m.setTemplates([pointLayer, lineLayer])
        await m.loadResumable()
        XCTAssertNotNil(m.resumable)
        m.resume()
        XCTAssertEqual(m.phase, .placing)
        XCTAssertEqual(m.vertices.count, 2)
        XCTAssertEqual(m.stream, .paused)
        XCTAssertNil(m.resumable)
        // The resumed shape is written back; let that finish before a second model shares the store.
        await settleWrites()

        let other = CaptureModel(source: FakeSource(), rules: FakeRules(requiredM: nil), geometry: FakeGeometry(), checkpoints: store, onPlaced: { _ in })
        other.setCollection(id: "c1", name: "Streets")
        other.setTemplates([pointLayer, lineLayer])
        await other.loadResumable()
        other.discardResumable()
        await settleWrites()
        XCTAssertNil(store.saved)
    }

    func testAShapeFromAnotherCollectionAsksForItsCollectionAndCarriesOnWhenItsLayersArrive() async {
        let store = MemoryCheckpoints()
        store.saved = PlacementCheckpoint(templateId: lineLayer.id, vertices: [LatLon(lat: 1, lon: 2)], streamed: false,
                                          collectionId: "c2", collectionName: "Trails")
        let m = CaptureModel(source: FakeSource(), rules: FakeRules(requiredM: nil), geometry: FakeGeometry(), checkpoints: store, onPlaced: { _ in })
        m.setCollection(id: "c1", name: "Streets")
        m.setTemplates([pointLayer])
        await m.loadResumable()
        m.resume()
        XCTAssertEqual(m.openCollection, "c2")
        XCTAssertEqual(m.phase, .idle)
        m.setCollection(id: "c2", name: "Trails")
        m.setTemplates([pointLayer, lineLayer])
        XCTAssertEqual(m.phase, .placing)
        XCTAssertEqual(m.vertices.count, 1)
    }
}
