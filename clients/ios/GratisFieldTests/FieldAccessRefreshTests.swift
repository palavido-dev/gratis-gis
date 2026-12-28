// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class FieldAccessRefreshTests: XCTestCase {
    private func access(add: Bool) -> CollectionFieldAccess {
        CollectionFieldAccess(layers: [LayerFieldAccess(dataLayerId: "dl", layerKey: "pts", canAdd: add, canEdit: false, canDelete: false, editRows: "own")])
    }

    private func layer(_ key: String, addable: Bool) -> LayerRecord {
        LayerRecord(collectionId: "c", dataLayerId: "dl", layerKey: key, label: key, geometryType: "Point", fieldsJson: "[]", schemaHash: "h",
                    editingPolicy: "all-rows", addable: addable, boundFormItemId: nil, syncVersion: nil, syncBboxJson: nil, attachmentsEnabled: true)
    }

    func testAnAnswerThatNamesLayersIsKept() {
        XCTAssertEqual(FieldAccessRefresh.accessToKeep(.answered(access(add: false)))?.entry(dataLayerId: "dl", layerKey: "pts")?.canAdd, false)
    }

    func testARefusalNoAnswerOrAnEmptyAnswerChangesNothing() {
        XCTAssertNil(FieldAccessRefresh.accessToKeep(.refused))
        XCTAssertNil(FieldAccessRefresh.accessToKeep(.noAnswer))
        XCTAssertNil(FieldAccessRefresh.accessToKeep(nil))
        XCTAssertNil(FieldAccessRefresh.accessToKeep(.answered(CollectionFieldAccess(layers: []))), "an answer naming no layer is not a decision")
    }

    func testAddIsOffOnlyForTheAccountThePortalRefusedAndTheLayerRowIsUntouched() {
        let layers = [layer("pts", addable: true), layer("other", addable: true)]
        XCTAssertEqual(access(add: false).lowerAdd(layers).map(\.addable), [false, true])
        // The rows themselves are the layer's own setting from the download: another person on the phone still reads Add on.
        XCTAssertEqual(layers.map(\.addable), [true, true])
        XCTAssertEqual(access(add: true).lowerAdd(layers).map(\.addable), [true, true])
    }

    func testAddComesBackAtTheNextAnswerThatAllowsIt() {
        let layers = [layer("pts", addable: true)]
        XCTAssertEqual(access(add: false).lowerAdd(layers).map(\.addable), [false])
        XCTAssertEqual(access(add: true).lowerAdd(layers).map(\.addable), [true])
    }

    func testALayerThatIsOffByItsOwnSettingStaysOff() {
        XCTAssertEqual(access(add: true).lowerAdd([layer("pts", addable: false)]).map(\.addable), [false])
    }

    private func queued(_ id: String, _ collection: String, owner: String, status: String) -> QueueRecord {
        QueueRecord(id: id, collectionId: collection, op: "insert", dataLayerId: "dl", layerKey: "pts", globalId: id, geometryJson: nil,
                    propertiesJson: "{}", queuedAt: "2026-12-28T00:00:00Z", schemaHash: "h", syncStatus: status, failureJson: nil,
                    lastAttemptAt: nil, retryCount: nil, ownerUserId: owner, baseObservationId: nil, conflictCurrentJson: nil, portal: "https://p/api")
    }

    func testOnlyCollectionsWithThisPersonsSendableWorkAreChecked() async throws {
        let db = try FieldDatabase()
        let scope = AccountScope(userId: "u1", portal: "https://p/api")
        try await db.saveQueueRow(queued("1", "mine", owner: "u1", status: "pending"))
        try await db.saveQueueRow(queued("2", "theirs", owner: "u2", status: "pending"))
        try await db.saveQueueRow(queued("3", "refused", owner: "u1", status: "rejected"))
        try await db.saveQueueRow(queued("4", "failed", owner: "u1", status: "failed"))
        let ids = try await db.collectionsToCheck(scope: scope)
        XCTAssertEqual(Set(ids), ["mine", "failed"])
    }

    func testManySlowChecksAreGivenOneLimitBetweenThemAndKeepNothing() async {
        let tally = Tally()
        let started = Date()
        let ids = (1...10).map { "c\($0)" }
        let kept = await FieldAccessRefresh.refreshAll(collectionIds: ids, total: 0.3, check: { _ in
            try? await Task.sleep(nanoseconds: 20_000_000_000)
            return .answered(self.access(add: false))
        }, keep: { id, _ in tally.add(id) })
        XCTAssertEqual(kept, 0)
        XCTAssertTrue(tally.ids.isEmpty)
        XCTAssertLessThan(Date().timeIntervalSince(started), 5, "ten slow checks stop at the one limit, not one after another")
    }

    func testChecksRunSideBySideSoOneSlowCollectionDoesNotHoldBackTheOthers() async {
        let tally = Tally()
        let kept = await FieldAccessRefresh.refreshAll(collectionIds: ["slow", "fast", "also-fast"], total: 0.5, check: { id in
            if id == "slow" { try? await Task.sleep(nanoseconds: 20_000_000_000) }
            return .answered(self.access(add: false))
        }, keep: { id, _ in tally.add(id) })
        XCTAssertEqual(kept, 2)
        XCTAssertEqual(Set(tally.ids), ["fast", "also-fast"])
    }

    func testAnAnswerIsKeptOnce() async {
        var kept = 0
        let done = await FieldAccessRefresh.refresh(collectionId: "c", check: { _ in .answered(self.access(add: false)) }, keep: { _ in kept += 1 })
        XCTAssertTrue(done)
        XCTAssertEqual(kept, 1)
    }

    func testARefusedOrMissingAnswerKeepsNothing() async {
        var kept = 0
        let refused = await FieldAccessRefresh.refresh(collectionId: "c", check: { _ in .refused }, keep: { _ in kept += 1 })
        let none = await FieldAccessRefresh.refresh(collectionId: "c", check: { _ in .noAnswer }, keep: { _ in kept += 1 })
        XCTAssertFalse(refused)
        XCTAssertFalse(none)
        XCTAssertEqual(kept, 0)
    }

    func testASlowCheckIsGivenUpOnAndKeepsNothing() async {
        var kept = 0
        let done = await FieldAccessRefresh.refresh(collectionId: "c", timeout: 0.05, check: { _ in
            try? await Task.sleep(nanoseconds: 5_000_000_000)
            return .answered(self.access(add: false))
        }, keep: { _ in kept += 1 })
        XCTAssertFalse(done)
        XCTAssertEqual(kept, 0)
    }

    func testAFailureWhileKeepingIsNotPassedOn() async {
        struct Boom: Error {}
        let done = await FieldAccessRefresh.refresh(collectionId: "c", check: { _ in .answered(self.access(add: false)) }, keep: { _ in throw Boom() })
        XCTAssertFalse(done)
    }

    func testKeepingAnAnswerWritesOnlyThePersonsAccessAndNeverALayerRow() async throws {
        let db = try FieldDatabase()
        let scope = AccountScope(userId: "u1", portal: "https://p/api")
        try await db.upsert(layer("pts", addable: true))
        try await FieldAccessRefresh.keepInDatabase(db, scope: scope, collectionId: "c", access: access(add: false))
        let layers = try await db.layers(collectionId: "c")
        XCTAssertTrue(layers[0].addable, "the row is still the layer's own setting")
        let lowered = await CollectionFieldAccess.lowerAdd(db: db, collectionId: "c", scope: scope, layers: layers)
        XCTAssertFalse(lowered[0].addable)
        let other = AccountScope(userId: "u2", portal: "https://p/api")
        let forOther = await CollectionFieldAccess.lowerAdd(db: db, collectionId: "c", scope: other, layers: layers)
        XCTAssertTrue(forOther[0].addable, "another person on the phone keeps Add")
        try await FieldAccessRefresh.keepInDatabase(db, scope: scope, collectionId: "c", access: access(add: true))
        let back = await CollectionFieldAccess.lowerAdd(db: db, collectionId: "c", scope: scope, layers: layers)
        XCTAssertTrue(back[0].addable, "Add returns at the next answer that allows it")
        let stored = CollectionFieldAccess.decode(try await db.form(id: CollectionFieldAccess.key("c", scope: scope)))
        XCTAssertEqual(stored?.entry(dataLayerId: "dl", layerKey: "pts")?.canAdd, true)
    }
}

private final class Tally: @unchecked Sendable {
    private let lock = NSLock()
    private var found: [String] = []
    func add(_ id: String) { lock.lock(); found.append(id); lock.unlock() }
    var ids: [String] { lock.lock(); defer { lock.unlock() }; return found }
}
