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
    /// What the server holds, as a feature's properties; nil means it has nothing to give.
    var currentProperties: String?
    var patchWriteError: Error?

    func featuresByEntity(dataLayerId: String, layerKey: String, collectionId: String, globalId: String) async throws -> Data {
        guard let currentProperties else { throw PortalError.notFound(message: "none") }
        return Data(#"{"features":[{"type":"Feature","id":"\#(globalId)","geometry":{"type":"Point","coordinates":[-117.2,33.5]},"properties":\#(currentProperties)}]}"#.utf8)
    }
    func presignUpload(contentType: String, sizeBytes: Int64) async throws -> PresignedUpload { throw PortalError.server(status: 500, message: "no") }
    func putPresigned(uploadUrl: String, data: Data, contentType: String) async throws {}

    func patchFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, properties: JSONValue,
                      geometry: JSONValue?, baseObservationId: String?, checkOnly: Bool) async throws -> Data? {
        calls.append("patch:\(globalId):\(checkOnly ? "check" : "write")")
        bases.append(baseObservationId)
        if let patchWriteError, !checkOnly { throw patchWriteError }
        return nil
    }

    private(set) var deleteRelatedSent: [Bool] = []

    func deleteFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       baseObservationId: String?, checkOnly: Bool, deleteRelated: Bool) async throws {
        calls.append("delete:\(globalId):\(checkOnly ? "check" : "write")")
        deleteRelatedSent.append(deleteRelated)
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

    func testTheLabelIsStoredWithTheRowAndTheNewestOneStandsAfterAFold() async throws {
        let db = try FieldDatabase()
        var first = edit("update", base: "obs-1", props: #"{"notes":"x"}"#)
        first.label = "Trash can"
        try await queue(db).enqueue(first)
        let stored = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(stored[0].label, "Trash can")
        // A later edit with no label keeps the name the row had.
        try await queue(db).enqueue(edit("update", base: "obs-1", props: #"{"notes":"y"}"#))
        let kept = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(kept[0].label, "Trash can")
        // A rename shows.
        var rename = edit("update", base: "obs-1", props: #"{"name":"Recycling bin"}"#)
        rename.label = "Recycling bin"
        try await queue(db).enqueue(rename)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0].label, "Recycling bin")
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

    private func layer(_ policy: String, addable: Bool = true, layerKey: String = "pts") -> LayerRecord {
        LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: layerKey, label: "Pts", geometryType: "Point", fieldsJson: "[]",
                    schemaHash: "h", editingPolicy: policy, addable: addable, boundFormItemId: nil, syncVersion: nil, syncBboxJson: nil)
    }

    func testOwnRowsOnlyLayersOfferEditsOnlyOnTheUsersOwnFeatures() {
        let mine = JSONValue.parse(#"{"_created_by":"u1","_created_at":"2026-12-09T12:00:00Z"}"#)
        let theirs = JSONValue.parse(#"{"_created_by":"u2","_created_at":"2026-12-09T12:00:00Z"}"#)
        XCTAssertTrue(EditRules.mayEdit(layer: layer("all-rows"), properties: theirs, queued: false, userId: "u1"))
        XCTAssertFalse(EditRules.mayEdit(layer: layer("all-rows", addable: false), properties: mine, queued: false, userId: "u1"))
        XCTAssertTrue(EditRules.mayEdit(layer: layer("own-rows-only"), properties: mine, queued: false, userId: "u1"))
        XCTAssertFalse(EditRules.mayEdit(layer: layer("own-rows-only"), properties: theirs, queued: false, userId: "u1"))
        XCTAssertTrue(EditRules.mayEdit(layer: layer("own-rows-only"), properties: nil, queued: true, userId: "u1"))
        // The portal's field access decides Edit and whose records, instead of the layer's Add setting.
        func access(add: Bool = false, edit: Bool, delete: Bool = false, rows: String) -> LayerFieldAccess {
            LayerFieldAccess(dataLayerId: "dl", layerKey: "pts", canAdd: add, canEdit: edit, canDelete: delete, editRows: rows)
        }
        XCTAssertTrue(EditRules.mayEdit(layer: layer("all-rows", addable: false), properties: theirs, queued: false, userId: "u1",
                                        access: access(edit: true, rows: "all")), "edit without add: a revisit of someone else's point")
        XCTAssertFalse(EditRules.mayEdit(layer: layer("all-rows", addable: false), properties: theirs, queued: false, userId: "u1",
                                         access: access(edit: true, rows: "own")), "own rows only")
        XCTAssertTrue(EditRules.mayEdit(layer: layer("all-rows", addable: false), properties: mine, queued: false, userId: "u1",
                                        access: access(edit: true, rows: "own")))
        XCTAssertFalse(EditRules.mayEdit(layer: layer("all-rows"), properties: mine, queued: false, userId: "u1", access: access(edit: false, rows: "all")))
        XCTAssertFalse(EditRules.mayDelete(layer: layer("all-rows"), properties: mine, queued: false, userId: "u1", collectionData: nil, links: [],
                                           access: access(edit: true, delete: false, rows: "all")))
        XCTAssertTrue(EditRules.mayDelete(layer: layer("all-rows"), properties: mine, queued: false, userId: "u1", collectionData: nil, links: [],
                                          access: access(edit: true, delete: true, rows: "all")))
        // An add-only share (add, no edit, no delete) still lets a collector edit and discard their own unsent record.
        let addOnly = access(add: true, edit: false, delete: false, rows: "own")
        XCTAssertTrue(EditRules.mayEdit(layer: layer("all-rows"), properties: nil, queued: true, userId: "u1", access: addOnly))
        XCTAssertTrue(EditRules.mayDelete(layer: layer("all-rows"), properties: nil, queued: true, userId: "u1", collectionData: nil, links: [], access: addOnly))
        XCTAssertFalse(EditRules.mayEdit(layer: layer("all-rows"), properties: mine, queued: false, userId: "u1", access: addOnly), "a record already on the server needs edit")
        XCTAssertFalse(EditRules.mayEdit(layer: layer("all-rows"), properties: nil, queued: true, userId: "u1", access: access(add: false, edit: true, rows: "all")), "no add: nothing to keep editing")
    }

    func testACollectionsOwnEditWindowClosesEditsOnceItHasRunOut() {
        let now = Date(timeIntervalSince1970: 1_796_000_000) // 2026-11-30
        let old = JSONValue.parse(#"{"_created_by":"u1","_created_at":"2026-11-01T00:00:00Z"}"#)
        let fresh = JSONValue.parse(#"{"_created_by":"u1","_created_at":"2026-11-29T12:00:00Z"}"#)
        let week = JSONValue.parse(#"{"ownEditWindow":"P7D"}"#)
        XCTAssertFalse(EditRules.mayEdit(layer: layer("own-rows-only"), properties: old, queued: false, userId: "u1", collectionData: week, now: now))
        XCTAssertTrue(EditRules.mayEdit(layer: layer("own-rows-only"), properties: fresh, queued: false, userId: "u1", collectionData: week, now: now))
        XCTAssertTrue(EditRules.mayEdit(layer: layer("own-rows-only"), properties: old, queued: false, userId: "u1", collectionData: JSONValue.parse("{}"), now: now),
                      "no window set means no limit")
    }

    func testTheEditWindowNoteSaysHowLongIsLeftOrThatTheTimeHasPassed() {
        let now = Date(timeIntervalSince1970: 1_796_000_000)
        let week = JSONValue.parse(#"{"ownEditWindow":"P7D"}"#)
        func window(_ created: String) -> EditWindow {
            EditRules.window(layer: layer("own-rows-only"), properties: JSONValue.parse(#"{"_created_by":"u1","_created_at":"\#(created)"}"#),
                             userId: "u1", collectionData: week, now: now)
        }
        XCTAssertEqual(window("2026-11-01T00:00:00Z"), .closed)
        guard case .open(let left) = window("2026-11-29T12:00:00Z") else { return XCTFail("a record inside its window is open") }
        XCTAssertGreaterThan(left, 0)
        XCTAssertEqual(EditRules.window(layer: layer("own-rows-only"), properties: nil, userId: "u1", collectionData: JSONValue.parse("{}"), now: now), .unlimited)
        // The same answer that hides Edit: closed here is exactly when mayEdit says no.
        XCTAssertFalse(EditRules.mayEdit(layer: layer("own-rows-only"), properties: JSONValue.parse(#"{"_created_by":"u1","_created_at":"2026-11-01T00:00:00Z"}"#),
                                         queued: false, userId: "u1", collectionData: week, now: now))
    }

    func testTheTimeLeftIsSaidInTheLargestWholeUnit() {
        XCTAssertEqual(EditRules.windowLeftText(3 * 86_400_000 + 5), "3 days left to edit")
        XCTAssertEqual(EditRules.windowLeftText(86_400_000), "1 day left to edit")
        XCTAssertEqual(EditRules.windowLeftText(5 * 3_600_000), "5 hours left to edit")
        XCTAssertEqual(EditRules.windowLeftText(3_600_000), "1 hour left to edit")
        XCTAssertEqual(EditRules.windowLeftText(90_000), "1 minute left to edit")
        XCTAssertEqual(EditRules.windowLeftText(10), "1 minute left to edit", "never zero")
        XCTAssertEqual(EditRules.windowLeftText(12 * 60_000), "12 minutes left to edit")
    }

    func testDeleteIsNotOfferedOnTheParentEndOfARelationshipOrWhenNoLinksAreKnown() {
        let parent = layer("all-rows", layerKey: "sites")
        let cascade = [RelatedLink(dataLayerId: "dl", childLayerKey: "visits", parentLayerKey: "sites", fkColumn: "site", recordName: "Visit", label: "Visits")]
        let keep = [RelatedLink(dataLayerId: "dl", childLayerKey: "visits", parentLayerKey: "sites", fkColumn: "site", recordName: "Visit", label: "Visits",
                                onParentDelete: "keep")]
        func may(_ links: [RelatedLink]?) -> Bool {
            EditRules.mayDelete(layer: parent, properties: nil, queued: true, userId: "u1", collectionData: nil, links: links)
        }
        XCTAssertFalse(may(cascade))
        XCTAssertTrue(may(keep), "a keep rule leaves the records alone")
        XCTAssertTrue(may([]))
        XCTAssertFalse(may(nil), "a collection downloaded before links were kept: nothing is known")
    }

    func testRelatedLinksComeFromTheDataLayersSublayers() throws {
        let sublayers = try XCTUnwrap(JSONValue.parse("""
        [{"id":"sites","geometryType":"Point","label":"Sites"},
         {"id":"visits","label":"Visits","parentFkColumn":"site","parentLayerId":"sites","recordName":"Visit","onParentDelete":"block"},
         {"id":"odd","parentFkColumn":"bad column"}]
        """)?.arrayValue)
        let links = RelatedLinks.fromDataLayer(dataLayerId: "dl", sublayers: sublayers)
        XCTAssertEqual(links.count, 1)
        XCTAssertEqual(links[0].childLayerKey, "visits")
        XCTAssertEqual(links[0].parentLayerKey, "sites")
        XCTAssertEqual(links[0].onParentDelete, "block")
        XCTAssertEqual(RelatedLinks.cascadesFrom(links, dataLayerId: "dl", layerKey: "sites").count, 1)
        XCTAssertEqual(RelatedLinks.cascadesFrom(links, dataLayerId: "dl", layerKey: "visits").count, 0)
        XCTAssertEqual(RelatedLinks.decode(FormRecord(id: "related:c1", schemaJson: RelatedLinks.encode(links), requiredEngineVersion: nil, cachedAt: "t")), links)
        XCTAssertNil(RelatedLinks.decode(nil))
    }

    func testTheOwnEditWindowReadsLikeAndroids() {
        let now = Date(timeIntervalSince1970: 1_796_000_000)
        func props(_ text: String) -> [String: JSONValue] { JSONValue.parse(text)?.objectValue ?? [:] }
        XCTAssertEqual(OwnEditWindow.windowOf(JSONValue.parse("{}")), OwnEditWindow.unlimited)
        XCTAssertEqual(OwnEditWindow.windowOf(JSONValue.parse(#"{"ownEditWindow":"P7D"}"#)), "P7D")
        XCTAssertNil(OwnEditWindow.windowOf(JSONValue.parse(#"{"ownEditWindow":null}"#)))
        XCTAssertEqual(OwnEditWindow.windowOf(JSONValue.parse(#"{"ownEditWindow":"soon"}"#)), OwnEditWindow.unlimited)
        XCTAssertEqual(OwnEditWindow.of(properties: props(#"{"_edit_window_remaining_ms":0}"#), window: "P30D", layerLimitsToOwnRows: false, now: now), .closed)
        XCTAssertEqual(OwnEditWindow.of(properties: props(#"{"_created_at":"2020-01-01T00:00:00Z"}"#), window: "P7D", layerLimitsToOwnRows: false, now: now), .unlimited)
        XCTAssertEqual(OwnEditWindow.of(properties: props("{}"), window: "P7D", layerLimitsToOwnRows: true, now: now, userId: "u1"), .closed)
        XCTAssertEqual(OwnEditWindow.of(properties: props(#"{"_created_at":"2026-11-29T12:00:00Z"}"#), window: nil, layerLimitsToOwnRows: true, now: now), .closed)
        XCTAssertEqual(OwnEditWindow.of(properties: props(#"{"_edit_window_remaining_ms":5}"#), window: "P7D", layerLimitsToOwnRows: false, now: now), .unlimited,
                       "a marked feature with no creation time is left to the server")
        let jan31 = SubmissionRecord.stampDate("2027-01-31T00:00:00Z")!
        XCTAssertEqual(OwnEditWindow.end(from: jan31, "P1M"), SubmissionRecord.stampDate("2027-02-28T00:00:00Z"), "months clamp to the end of a short month")
        XCTAssertNil(OwnEditWindow.end(from: jan31, "soon"))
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

    func testADeleteOfAFeatureWithRelatedTablesSendsTheConfirmationWithTheWrite() async throws {
        let db = try FieldDatabase()
        let link = RelatedLink(dataLayerId: "dl", childLayerKey: "visits", parentLayerKey: "pts", fkColumn: "site", recordName: "Visit", label: "Visits")
        try await db.upsert(FormRecord(id: RelatedLinks.key("c1"), schemaJson: RelatedLinks.encode([link]), requiredEngineVersion: nil, cachedAt: "t"))
        try await queue(db).enqueue(edit("delete", base: "obs-7", props: nil))
        let api = WriteLog()
        let r = try await drain(db, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(api.deleteRelatedSent, [false, true], "the dry run asks plainly; the write carries the confirmation")
    }

    func testADeleteOfAFeatureWithNoRelatedTablesSendsNoConfirmation() async throws {
        let db = try FieldDatabase()
        try await queue(db).enqueue(edit("delete", base: "obs-7", props: nil))
        let api = WriteLog()
        _ = try await drain(db, api)
        XCTAssertEqual(api.deleteRelatedSent, [false, false])
    }

    func testASendLeavesAnotherAccountsCopyAlone() async throws {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c1", title: "T", mapId: "m1", dataJson: "{}", downloadedAt: "2026-12-05T00:00:00Z",
                                             ownerUserId: "someone-else", portal: scope.portal))
        try await db.insertFeatures([FeatureRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1",
                                                   featureJson: #"{"type":"Feature","properties":{}}"#, cachedAt: "t")])
        try await queue(db).enqueue(edit("delete", base: "obs-7", props: nil))
        let r = try await drain(db, WriteLog())
        XCTAssertEqual(r.synced, 1)
        let kept = try await db.feature(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1")
        XCTAssertNotNil(kept, "the other account's cached copy is not touched by this account's delete")
    }

    func testAnotherAccountsUnsentEditsAreNotOnThisAccountsRecord() async throws {
        let db = try FieldDatabase()
        let theirs = AccountScope(userId: "someone-else", portal: scope.portal)
        var other = edit("update", base: "obs-1", props: #"{"name":"X"}"#)
        other.scope = theirs
        try await queue(db).enqueue(other)
        try await queue(db).enqueue(edit("update", base: "obs-1", props: #"{"name":"B"}"#))
        let all = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(all.count, 2)
        let mine = AppModel.ownEdits(all, of: "f1", dataLayerId: "dl", layerKey: "pts", account: scope)
        XCTAssertEqual(mine.count, 1)
        XCTAssertEqual(mine.first?.ownerUserId, scope.userId)
        XCTAssertTrue(AppModel.ownEdits(all, of: "f1", dataLayerId: "dl", layerKey: "pts", account: nil).isEmpty)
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

    func testAnUpdateWhoseAnswerWasLostIsDoneNotAConflict() async throws {
        let db = try FieldDatabase()
        try await queue(db).enqueue(edit("update", base: "obs-1", props: #"{"name":"B"}"#))
        let api = WriteLog()
        api.patchWriteError = PortalError.conflict(message: "changed", code: "feature-conflict")
        api.currentProperties = #"{"name":"B","_observation_id":"obs-2"}"#
        let r = try await drain(db, api)
        XCTAssertEqual(r.synced, 1, "the server already holds this device's own write")
        XCTAssertEqual(r.rejected, 0)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(rows.isEmpty)
    }

    func testAnotherPersonsEditIsKeptBesideTheParkedRow() async throws {
        let db = try FieldDatabase()
        try await queue(db).enqueue(edit("update", base: "obs-1", props: #"{"name":"B"}"#))
        let api = WriteLog()
        api.patchWriteError = PortalError.conflict(message: "changed", code: "feature-conflict")
        api.currentProperties = #"{"name":"Somebody else","_observation_id":"obs-2"}"#
        let r = try await drain(db, api)
        XCTAssertEqual(r.rejected, 1)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows[0].syncStatus, "rejected")
        XCTAssertTrue(rows[0].conflictCurrentJson?.contains("Somebody else") ?? false)
    }

    func testALaterEditMovesOntoTheVersionAnEarlierOneWrote() async throws {
        let db = try FieldDatabase()
        try await db.insertFeatures([FeatureRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1",
                                                   featureJson: #"{"type":"Feature","properties":{"name":"A","_observation_id":"obs-1"}}"#, cachedAt: "t")])
        try await queue(db).enqueue(edit("update", base: "obs-1", props: #"{"name":"B"}"#))
        var first = try await db.queuedRows(collectionId: "c1")[0]
        // A second edit made while the first was being sent is its own row, captured against the old version.
        var second = first
        second.id = "second"
        second.queuedAt = "9999-01-01T00:00:00.000Z"
        second.propertiesJson = #"{"name":"C"}"#
        try await db.saveQueueRow(second)
        first.queuedAt = "2026-12-08T00:00:00.000Z"
        try await db.saveQueueRow(first)
        let api = WriteLog()
        api.currentProperties = #"{"name":"B","_observation_id":"obs-2"}"#
        _ = try await drain(db, api)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 1, "the later row waits for the next pass")
        XCTAssertEqual(rows[0].id, "second")
        XCTAssertEqual(rows[0].baseObservationId, "obs-2")
    }
}
