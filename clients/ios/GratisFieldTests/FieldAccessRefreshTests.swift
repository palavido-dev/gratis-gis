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

    func testAddIsLoweredWherePortalSaysNoAndNeverRaised() {
        let changed = FieldAccessRefresh.withAddLowered([layer("pts", addable: true), layer("other", addable: true)], access: access(add: false))
        XCTAssertEqual(changed.map(\.layerKey), ["pts"])
        XCTAssertTrue(changed.allSatisfy { !$0.addable })
        XCTAssertTrue(FieldAccessRefresh.withAddLowered([layer("pts", addable: false)], access: access(add: true)).isEmpty,
                      "a layer that was off stays off until the next download")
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

    func testTheKeptAnswerLowersAddInTheDatabase() async throws {
        let db = try FieldDatabase()
        let scope = AccountScope(userId: "u1", portal: "https://p/api")
        try await db.upsert(layer("pts", addable: true))
        try await FieldAccessRefresh.keepInDatabase(db, scope: scope, collectionId: "c", access: access(add: false))
        let layers = try await db.layers(collectionId: "c")
        XCTAssertFalse(layers[0].addable)
        let stored = CollectionFieldAccess.decode(try await db.form(id: CollectionFieldAccess.key("c", scope: scope)))
        XCTAssertEqual(stored?.entry(dataLayerId: "dl", layerKey: "pts")?.canAdd, false)
    }
}
