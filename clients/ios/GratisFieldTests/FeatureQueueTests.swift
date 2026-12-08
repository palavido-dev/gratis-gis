// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// A fold with the engine's rule for the two cases that matter here: an insert then a delete cancels out, anything
/// else keeps the last edit's op (an insert then an update stays an insert).
private struct RuleFold: FoldEngine {
    func foldChain(_ chain: [FoldLink]) async throws -> FoldLink? {
        guard let first = chain.first, let last = chain.last else { return nil }
        if first.op == "insert", last.op == "delete" { return nil }
        var merged = last
        if first.op == "insert" { merged.op = "insert" }
        return merged
    }
}

private final class WriteLog: FeatureWriteAPI {
    private(set) var calls: [String] = []
    var deleteError: Error?
    private(set) var bases: [String?] = []

    func insertFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, geometry: JSONValue?, properties: JSONValue) async throws {}
    func featuresByEntity(dataLayerId: String, layerKey: String, collectionId: String, globalId: String) async throws -> Data {
        throw PortalError.notFound(message: "none")
    }
    func presignUpload(contentType: String, sizeBytes: Int64) async throws -> PresignedUpload { throw PortalError.server(status: 500, message: "no") }
    func putPresigned(uploadUrl: String, data: Data, contentType: String) async throws {}

    func patchFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, properties: JSONValue,
                      geometry: JSONValue?, baseObservationId: String?, checkOnly: Bool) async throws -> Data? {
        calls.append("patch:\(globalId):\(checkOnly ? "check" : "write")")
        bases.append(baseObservationId)
        return nil
    }

    func deleteFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       baseObservationId: String?, checkOnly: Bool) async throws {
        calls.append("delete:\(globalId):\(checkOnly ? "check" : "write")")
        bases.append(baseObservationId)
        if let deleteError, !checkOnly { throw deleteError }
    }
}

final class FeatureQueueTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")

    private func edit(_ op: String, _ id: String = "f1", base: String? = nil, props: String? = #"{"name":"A"}"#) -> FeatureEdit {
        FeatureEdit(collectionId: "c1", op: op, dataLayerId: "dl", layerKey: "pts", globalId: id,
                    geometry: JSONValue.parse(#"{"type":"Point","coordinates":[-117.2,33.5]}"#),
                    properties: props.flatMap { JSONValue.parse($0) }, schemaHash: "h", scope: scope, baseObservationId: base)
    }

    private func queue(_ db: FieldDatabase) -> FeatureQueue { FeatureQueue(db: db, engine: RuleFold()) }

    func testADeleteOfASentFeatureIsQueuedWithItsBase() async throws {
        let db = try FieldDatabase()
        let result = try await queue(db).enqueue(edit("delete", base: "obs-7", props: nil))
        XCTAssertEqual(result, .queued)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0].op, "delete")
        XCTAssertEqual(rows[0].baseObservationId, "obs-7")
        XCTAssertEqual(rows[0].ownerUserId, "u1")
        XCTAssertEqual(rows[0].syncStatus, "pending")
    }

    func testAnUnsentInsertThatIsDeletedLeavesNothingToSend() async throws {
        let db = try FieldDatabase()
        try await queue(db).enqueue(edit("insert"))
        let log = try await db.submissions(collectionId: "c1", since: "2000-01-01T00:00:00.000Z")
        XCTAssertEqual(log.count, 1)
        let result = try await queue(db).enqueue(edit("delete", props: nil))
        XCTAssertEqual(result, .annihilated)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(rows.isEmpty)
        let after = try await db.submissions(collectionId: "c1", since: "2000-01-01T00:00:00.000Z")
        XCTAssertTrue(after.isEmpty, "a feature that never left the phone is not a submission")
    }

    func testAnEditFoldsIntoTheOutstandingRowAndKeepsItsIdAndBase() async throws {
        let db = try FieldDatabase()
        try await queue(db).enqueue(edit("update", base: "obs-1", props: #"{"name":"B"}"#))
        let first = try await db.queuedRows(collectionId: "c1")
        let result = try await queue(db).enqueue(edit("update", base: "obs-2", props: #"{"name":"C"}"#))
        XCTAssertEqual(result, .folded)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0].id, first[0].id)
        XCTAssertEqual(rows[0].baseObservationId, "obs-1", "the chain was captured against what the oldest row read")
        XCTAssertEqual(JSONValue.parse(rows[0].propertiesJson ?? "")?["name"]?.stringValue, "C")
    }

    func testARowADrainHasSentIsNeverFoldedInto() async throws {
        let db = try FieldDatabase()
        try await queue(db).enqueue(edit("update", base: "obs-1"))
        var sent = try await db.queuedRows(collectionId: "c1")[0]
        sent.mayHaveReachedServer = true
        sent.syncStatus = "syncing"
        try await db.saveQueueRow(sent)
        let result = try await queue(db).enqueue(edit("delete", props: nil))
        XCTAssertEqual(result, .queued)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 2)
    }

    func testAnotherAccountsRowIsNotFoldedInto() async throws {
        let db = try FieldDatabase()
        try await queue(db).enqueue(edit("update"))
        let other = AccountScope(userId: "u2", portal: scope.portal)
        var theirs = edit("update")
        theirs.scope = other
        let result = try await queue(db).enqueue(theirs)
        XCTAssertEqual(result, .queued)
    }

    func testOwnRowsOnlyLayersOfferEditsOnlyOnTheUsersOwnFeatures() {
        func layer(_ policy: String, addable: Bool = true) -> LayerRecord {
            LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Pts", geometryType: "Point", fieldsJson: "[]",
                        schemaHash: "h", editingPolicy: policy, addable: addable, boundFormItemId: nil, syncVersion: nil, syncBboxJson: nil)
        }
        let mine = JSONValue.parse(#"{"_created_by":"u1"}"#)
        let theirs = JSONValue.parse(#"{"_created_by":"u2"}"#)
        XCTAssertTrue(EditRules.mayEdit(layer: layer("all-rows"), properties: theirs, queued: false, userId: "u1"))
        XCTAssertFalse(EditRules.mayEdit(layer: layer("all-rows", addable: false), properties: mine, queued: false, userId: "u1"))
        XCTAssertTrue(EditRules.mayEdit(layer: layer("own-rows-only"), properties: mine, queued: false, userId: "u1"))
        XCTAssertFalse(EditRules.mayEdit(layer: layer("own-rows-only"), properties: theirs, queued: false, userId: "u1"))
        XCTAssertTrue(EditRules.mayEdit(layer: layer("own-rows-only"), properties: nil, queued: true, userId: "u1"))
    }

    // MARK: the drain

    private func drain(_ db: FieldDatabase, _ api: WriteLog) async throws -> SyncResult {
        let engine = FieldEngineDrain(engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self)))
        return try await QueueDrain(db: db, engine: engine, api: api).drain(collectionId: "c1", scope: scope, manual: true)
    }

    func testADeleteIsCheckedThenSentAndTheCachedCopyGoes() async throws {
        let db = try FieldDatabase()
        try await db.insertFeatures([FeatureRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1",
                                                   featureJson: #"{"type":"Feature","properties":{}}"#, cachedAt: "t")])
        try await queue(db).enqueue(edit("delete", base: "obs-7", props: nil))
        let api = WriteLog()
        let r = try await drain(db, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(api.calls, ["delete:f1:check", "delete:f1:write"])
        XCTAssertEqual(api.bases.compactMap { $0 }, ["obs-7", "obs-7"])
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(rows.isEmpty)
        let cached = try await db.feature(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1")
        XCTAssertNil(cached)
    }

    func testAnUpdateIsCheckedThenWritten() async throws {
        let db = try FieldDatabase()
        try await queue(db).enqueue(edit("update", base: "obs-1", props: #"{"name":"B"}"#))
        let api = WriteLog()
        let r = try await drain(db, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(api.calls, ["patch:f1:check", "patch:f1:write"])
    }

    func testAConflictOnADeleteParksTheRowForAPerson() async throws {
        let db = try FieldDatabase()
        try await queue(db).enqueue(edit("delete", base: "obs-7", props: nil))
        let api = WriteLog()
        api.deleteError = PortalError.conflict(message: "Edited by someone else", code: "feature-conflict")
        let r = try await drain(db, api)
        XCTAssertEqual(r.rejected, 1)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows[0].syncStatus, "rejected")
    }
}
