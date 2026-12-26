// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

enum PickListPlain {
    static func item(_ type: String, _ data: JSONValue?) -> PickListRefs.Fetched { PickListRefs.Fetched(type: type, data: data) }
}

final class PickListHealTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")

    private func good(_ codes: String...) -> PickListRefs.Fetched {
        PickListRefs.Fetched(type: "pick_list", data: .object(["entries": .array(codes.map { .object(["code": .string($0), "label": .string($0)]) })]))
    }
    private actor Kept {
        var ids: [String] = []
        func add(_ id: String) { ids.append(id) }
        func sorted() -> [String] { ids.sorted() }
    }

    func testAMissingListIsFetchedAndKeptAndOneThePhoneHoldsIsNotAskedFor() async {
        let kept = Kept()
        let n = await PickListRefs.healMissing(
            ids: ["have", "missing", "gone"],
            have: { $0 == "have" },
            fetch: { id in id == "gone" ? nil : self.good("a") },
            store: { id, _ in await kept.add(id) })
        XCTAssertEqual(n, 1)
        let ids = await kept.sorted()
        XCTAssertEqual(ids, ["missing"])
    }

    func testAnEmptyListOrAnotherKindOfItemIsNotKeptAsAGoodList() async {
        let kept = Kept()
        let n = await PickListRefs.healMissing(
            ids: ["empty", "map", "nodata", "ok"],
            have: { _ in false },
            fetch: { id in
                switch id {
                case "empty": return PickListPlain.item("pick_list", .object(["entries": .array([])]))
                case "map": return PickListPlain.item("map", .object(["entries": .array([.object(["code": .string("a")])])]))
                case "nodata": return PickListPlain.item("pick_list", nil)
                default: return self.good("a")
                }
            },
            store: { id, _ in await kept.add(id) })
        XCTAssertEqual(n, 1)
        let ids = await kept.sorted()
        XCTAssertEqual(ids, ["ok"])
    }

    func testAListThatNeverAnswersIsLeftMissingAndTheRestStillGo() async {
        let kept = Kept()
        let n = await PickListRefs.healMissing(
            ids: ["slow", "ok"],
            have: { _ in false },
            fetch: { id in
                if id == "slow" { try? await Task.sleep(nanoseconds: 30_000_000_000); return nil }
                return self.good("a")
            },
            store: { id, _ in await kept.add(id) },
            timeout: 0.5)
        XCTAssertEqual(n, 1)
        let ids = await kept.sorted()
        XCTAssertEqual(ids, ["ok"])
    }

    func testFiveSlowListsHoldTheFormForTheOneCapNotFiveCaps() async {
        let start = Date()
        let n = await PickListRefs.healMissing(
            ids: ["a", "b", "c", "d", "e"],
            have: { _ in false },
            fetch: { _ in try? await Task.sleep(nanoseconds: 30_000_000_000); return nil },
            store: { _, _ in },
            timeout: 0.5)
        XCTAssertEqual(n, 0)
        XCTAssertLessThan(Date().timeIntervalSince(start), 2.0)
    }

    func testNothingIsAskedWhenThePhoneKnowsItIsOffline() async {
        let asked = Kept()
        let n = await PickListRefs.healMissing(
            ids: ["a"], have: { _ in false },
            fetch: { id in await asked.add(id); return self.good("a") },
            store: { _, _ in }, online: { false })
        XCTAssertEqual(n, 0)
        let ids = await asked.sorted()
        XCTAssertEqual(ids, [])
    }

    func testTheFormOpensWithAListItFetchedAndWithoutOneItCouldNot() async throws {
        let db = try FieldDatabase()
        let schema: JSONObject = ["questions": .array([
            .object(["id": .string("a"), "type": .string("select-one"), "pickListId": .string("p1")]),
            .object(["id": .string("b"), "type": .string("select-one"), "pickListId": .string("p2")]),
        ])]
        let list: JSONValue = .object(["entries": .array([.object(["code": .string("x"), "label": .string("Ex")])])])
        let resolved = try await FormCaptureModel.resolvePickLists(schema, db: db, scope: scope, fetch: { id in id == "p1" ? PickListRefs.Fetched(type: "pick_list", data: list) : nil })
        guard case .array(let qs)? = resolved["questions"] else { return XCTFail("questions") }
        XCTAssertEqual(qs[0]["choices"]?.arrayValue?.count, 1, "the fetched list's choices are in")
        XCTAssertNil(qs[1]["choices"], "a list that could not be had leaves the question without choices")
        let kept = try await db.form(id: PickListRefs.key(scope, "p1"))
        XCTAssertNotNil(kept, "and it is kept for next time")
    }

    func testAStoredValueMissingFromTheFetchedListIsStillThereAfterSaving() async throws {
        let engine = try FieldEngine.load(from: Bundle(for: FieldEngine.self))
        let db = try FieldDatabase()
        let schema: JSONObject = ["title": .string("T"), "questions": .array([
            .object(["id": .string("a"), "type": .string("select-one"), "label": .string("A"), "pickListId": .string("p1")]),
            .object(["id": .string("b"), "type": .string("text"), "label": .string("B")]),
        ])]
        let list: JSONValue = .object(["entries": .array([.object(["code": .string("x"), "label": .string("Ex")])])])
        let resolved = try await FormCaptureModel.resolvePickLists(schema, db: db, scope: scope, fetch: { _ in PickListRefs.Fetched(type: "pick_list", data: list) })
        let s = FormSession(schema: resolved, engine: FieldEngineFormEngine(engine: engine))
        // The record was saved when the list still held "old"; the list the portal sends now does not.
        var snap = try await s.open(["a": .string("old")])
        snap = try await s.set(snap, path: "b", value: .string("changed"))
        XCTAssertEqual(snap.response["a"], .string("old"), "opening and editing another question leaves the old value alone")
        let outcome = try await s.submit(snap)
        guard case .valid(_, let properties, _) = outcome else { return XCTFail("a value the list no longer has must not block saving: \(outcome)") }
        XCTAssertEqual(properties["a"], .string("old"))
        XCTAssertEqual(properties["b"], .string("changed"))
    }

    func testAnOldSharedListGoesToTheOwnerOfTheCollectionThatUsesItAndNoOneElse() async throws {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal))
        try await db.upsert(LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                        fieldsJson: #"[{"name":"a","domain":{"type":"coded-value-ref","pickListItemId":"pl1"}}]"#,
                                        schemaHash: "h", editingPolicy: "open", addable: true, boundFormItemId: nil))
        try await db.upsert(FormRecord(id: PickListRefs.keyPrefix + "pl1", schemaJson: #"{"entries":[{"code":"a","label":"A"}]}"#, requiredEngineVersion: nil, cachedAt: "t"))
        try await db.upsert(FormRecord(id: PickListRefs.keyPrefix + "unused", schemaJson: #"{"entries":[{"code":"b","label":"B"}]}"#, requiredEngineVersion: nil, cachedAt: "t"))
        let moved = await PickListRefs.migrate(db: db)
        XCTAssertTrue(moved)
        let mine = try await db.form(id: PickListRefs.key(scope, "pl1"))
        XCTAssertNotNil(mine, "the owner keeps the list the collection uses")
        let unused = try await db.form(id: PickListRefs.key(scope, "unused"))
        XCTAssertNil(unused, "a list no collection uses is dropped")
        let other = try await db.form(id: PickListRefs.key(AccountScope(userId: "u2", portal: scope.portal), "pl1"))
        XCTAssertNil(other, "another person does not get it")
        let left = try await db.forms(idPrefix: PickListRefs.keyPrefix)
        XCTAssertTrue(left.isEmpty, "the shared copies are gone")
        let movedAgain = await PickListRefs.migrate(db: db)
        XCTAssertTrue(movedAgain)
        let again = try await db.form(id: PickListRefs.key(scope, "pl1"))
        XCTAssertNotNil(again, "running it again changes nothing")
    }

    private func oldListDatabase() async throws -> FieldDatabase {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal))
        try await db.upsert(LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                        fieldsJson: #"[{"name":"a","domain":{"type":"coded-value-ref","pickListItemId":"pl1"}}]"#,
                                        schemaHash: "h", editingPolicy: "open", addable: true, boundFormItemId: nil))
        try await db.upsert(FormRecord(id: PickListRefs.keyPrefix + "pl1", schemaJson: #"{"entries":[{"code":"a","label":"A"}]}"#, requiredEngineVersion: nil, cachedAt: "t"))
        return db
    }

    func testAMoveKeepsAListThePersonAlreadyHasUnderTheirOwnKey() async throws {
        let db = try await oldListDatabase()
        try await db.upsert(FormRecord(id: PickListRefs.key(scope, "pl1"), schemaJson: #"{"entries":[{"code":"newer","label":"N"}]}"#, requiredEngineVersion: nil, cachedAt: "t2"))
        let moved = await PickListRefs.migrate(db: db)
        XCTAssertTrue(moved)
        let kept = try await db.form(id: PickListRefs.key(scope, "pl1"))
        XCTAssertEqual(kept?.cachedAt, "t2", "the newer list stays")
        let left = try await db.forms(idPrefix: PickListRefs.keyPrefix)
        XCTAssertTrue(left.isEmpty, "the shared copy is gone")
    }

    private func ownLists(_ db: FieldDatabase, _ other: AccountScope) async throws {
        for (who, id) in [(scope, "pl1"), (scope, "pl-other"), (other, "pl1")] {
            try await db.upsert(FormRecord(id: PickListRefs.key(who, id), schemaJson: #"{"entries":[{"code":"a","label":"A"}]}"#, requiredEngineVersion: nil, cachedAt: "t"))
        }
    }

    func testRemovingTheCollectionDropsThePersonsOwnListsItNamedAndNoOneElses() async throws {
        let db = try await oldListDatabase()
        let other = AccountScope(userId: "u2", portal: scope.portal)
        try await ownLists(db, other)
        let removal = CollectionRemoval(db: db, blobs: nil, supportDir: FileManager.default.temporaryDirectory)
        let result = try await removal.removeConfirmed(scope: scope, collectionId: "c1", confirmed: nil)
        XCTAssertEqual(result, .removed)
        let named = try await db.form(id: PickListRefs.key(scope, "pl1"))
        XCTAssertNil(named, "the list the removed collection named is gone")
        let unnamed = try await db.form(id: PickListRefs.key(scope, "pl-other"))
        XCTAssertNotNil(unnamed, "a list it did not name is left")
        let theirs = try await db.form(id: PickListRefs.key(other, "pl1"))
        XCTAssertNotNil(theirs, "another person's list is never touched")
    }

    func testDroppingUnusedListsKeepsOnesAStillOwnedCollectionNamesAndNoOnesElse() async throws {
        let db = try await oldListDatabase()
        let other = AccountScope(userId: "u2", portal: scope.portal)
        try await ownLists(db, other)
        await PickListRefs.dropUnused(db: db, scope: scope)
        let named = try await db.form(id: PickListRefs.key(scope, "pl1"))
        XCTAssertNotNil(named, "a list a collection it still owns names stays")
        let unnamed = try await db.form(id: PickListRefs.key(scope, "pl-other"))
        XCTAssertNil(unnamed, "a list nothing names goes")
        let theirs = try await db.form(id: PickListRefs.key(other, "pl1"))
        XCTAssertNotNil(theirs, "another person's list is never touched")
    }

    func testASweepThatCannotReadAFormTheCollectionIsBoundToDeletesNothing() async throws {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal))
        try await db.upsert(LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                        fieldsJson: "[]", schemaHash: "h", editingPolicy: "open", addable: true, boundFormItemId: "form-1"))
        try await db.upsert(FormRecord(id: "form-1", schemaJson: "this is not a form", requiredEngineVersion: nil, cachedAt: "t"))
        try await db.upsert(FormRecord(id: PickListRefs.key(scope, "pl-other"), schemaJson: #"{"entries":[{"code":"a","label":"A"}]}"#, requiredEngineVersion: nil, cachedAt: "t"))
        let finished = await PickListRefs.dropUnused(db: db, scope: scope)
        XCTAssertFalse(finished, "the sweep says it was stopped")
        let kept = try await db.form(id: PickListRefs.key(scope, "pl-other"))
        XCTAssertNotNil(kept, "so the list nothing names is still there")
    }

    /// Work of this person in collections someone else owns and in one nobody owns, and a draft started on the live map
    /// (no layers), each of which names its own pick list.
    private func othersCollections(_ db: FieldDatabase) async throws {
        let fields = { (id: String) in #"[{"name":"a","domain":{"type":"coded-value-ref","pickListItemId":"\#(id)"}}]"# }
        for (cid, owner, portal, list) in [("c2", Optional("u2"), Optional(scope.portal), "plShared"), ("c3", nil, nil, "plNoOwner")] as [(String, String?, String?, String)] {
            try await db.upsert(CollectionRecord(id: cid, title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: owner, portal: portal))
            try await db.upsert(LayerRecord(collectionId: cid, dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                            fieldsJson: fields(list), schemaHash: "h", editingPolicy: "open", addable: true, boundFormItemId: nil))
            try await db.saveDraft(DraftRecord(id: "d-\(cid)", collectionId: cid, formId: "f", layerKey: "pts", dataLayerId: "dl", responseJson: "{}",
                                            updatedAt: "t", ownerUserId: scope.userId, portal: scope.portal, geometryJson: nil, gpsFixJson: nil))
        }
        try await db.upsert(FormRecord(id: "live-form", schemaJson: #"{"questions":[{"id":"q","type":"select-one","pickListId":"plLive"}]}"#, requiredEngineVersion: nil, cachedAt: "t"))
        try await db.saveDraft(DraftRecord(id: "d-live", collectionId: "gone", formId: "live-form", layerKey: nil, dataLayerId: nil, responseJson: "{}",
                                        updatedAt: "t", ownerUserId: scope.userId, portal: scope.portal, geometryJson: nil, gpsFixJson: nil))
        for id in ["plShared", "plNoOwner", "plLive", "pl-other"] {
            try await db.upsert(FormRecord(id: PickListRefs.key(scope, id), schemaJson: #"{"entries":[{"code":"a","label":"A"}]}"#, requiredEngineVersion: nil, cachedAt: "t"))
        }
    }

    func testAnOpenDraftKeepsItsListInACollectionSomeoneElseOwnsOrNoOneOwnsOrNoneAtAll() async throws {
        let db = try await oldListDatabase()
        try await othersCollections(db)
        let finished = await PickListRefs.dropUnused(db: db, scope: scope)
        XCTAssertTrue(finished)
        for id in ["plShared", "plNoOwner", "plLive"] {
            let kept = try await db.form(id: PickListRefs.key(scope, id))
            XCTAssertNotNil(kept, "\(id) is kept for the draft that uses it")
        }
        let gone = try await db.form(id: PickListRefs.key(scope, "pl-other"))
        XCTAssertNil(gone, "a list nothing names goes")
    }

    func testAnUnsentRecordWithNoDraftKeepsItsListInACollectionSomeoneElseOwns() async throws {
        let db = try await oldListDatabase()
        try await othersCollections(db)
        for cid in ["c2", "c3"] { try await db.deleteDraft(id: "d-\(cid)") }
        for cid in ["c2", "c3"] {
            try await db.saveQueueRow(QueueRecord(id: "q-\(cid)", collectionId: cid, op: "insert", dataLayerId: "dl", layerKey: "pts", globalId: "g-\(cid)",
                                            geometryJson: nil, propertiesJson: "{}", queuedAt: "t", schemaHash: "h", syncStatus: "pending",
                                            failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: scope.userId,
                                            baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal))
        }
        let finished = await PickListRefs.dropUnused(db: db, scope: scope)
        XCTAssertTrue(finished)
        for id in ["plShared", "plNoOwner"] {
            let kept = try await db.form(id: PickListRefs.key(scope, id))
            XCTAssertNotNil(kept, "\(id) is kept for the unsent record that uses it")
        }
    }

    func testRemovingACollectionKeepsAListAnotherPersonsCollectionWithMyDraftNames() async throws {
        let db = try await oldListDatabase()
        try await othersCollections(db)
        try await db.upsert(FormRecord(id: PickListRefs.key(scope, "pl1"), schemaJson: #"{"entries":[]}"#, requiredEngineVersion: nil, cachedAt: "t"))
        // c2 (someone else's) also names pl1, with my draft in it.
        try await db.upsert(LayerRecord(collectionId: "c2", dataLayerId: "dl", layerKey: "two", label: "Two", geometryType: "Point",
                                        fieldsJson: #"[{"name":"a","domain":{"type":"coded-value-ref","pickListItemId":"pl1"}}]"#,
                                        schemaHash: "h", editingPolicy: "open", addable: true, boundFormItemId: nil))
        let removal = CollectionRemoval(db: db, blobs: nil, supportDir: FileManager.default.temporaryDirectory)
        let result = try await removal.removeConfirmed(scope: scope, collectionId: "c1", confirmed: nil)
        XCTAssertEqual(result, .removed)
        let kept = try await db.form(id: PickListRefs.key(scope, "pl1"))
        XCTAssertNotNil(kept, "pl1 is still named by the collection my draft belongs to")
    }

    func testAReadDuringTheMoveWaitsForItAndSeesTheList() async throws {
        let db = try await oldListDatabase()
        db.pickListsMigrated = Task {
            try? await Task.sleep(nanoseconds: 300_000_000)
            return await PickListRefs.migrate(db: db)
        }
        let row = await PickListRefs.read(db: db, scope: scope, id: "pl1", migrated: await PickListRefs.moveDone(db))
        XCTAssertNotNil(row, "the read waited and found the list under the person's own key")
        let moved = try await db.form(id: PickListRefs.key(scope, "pl1"))
        XCTAssertNotNil(moved)
    }

    func testAReadAfterAFailedMoveFallsBackToTheSharedListOnlyForAnOwnedCollection() async throws {
        let db = try await oldListDatabase()
        db.pickListsMigrated = Task { false }
        let mine = await PickListRefs.read(db: db, scope: scope, id: "pl1", migrated: false)
        XCTAssertNotNil(mine, "the owner reads it")
        let other = await PickListRefs.read(db: db, scope: AccountScope(userId: "u2", portal: scope.portal), id: "pl1", migrated: false)
        XCTAssertNil(other, "someone who owns no collection that names it does not")
        db.pickListsMigrated = Task { true }
        let after = await PickListRefs.read(db: db, scope: scope, id: "pl1", migrated: true)
        XCTAssertNil(after, "once the move has succeeded the shared copy is never read")
    }

    func testAMoveThatTakesTooLongCountsAsNotDoneAfterTheCap() async throws {
        let db = try await oldListDatabase()
        db.pickListsMigrated = Task { try? await Task.sleep(nanoseconds: 30_000_000_000); return true }
        let start = Date()
        let done = await PickListRefs.moveDone(db, seconds: 0.3)
        XCTAssertFalse(done)
        XCTAssertLessThan(Date().timeIntervalSince(start), 3.0)
    }

    func testAMoveThatCommitsBetweenTheTwoReadsStillShowsTheList() async throws {
        let db = try await oldListDatabase()
        let row = await PickListRefs.read(db: db, scope: scope, id: "pl1", migrated: false, betweenReads: {
            _ = await PickListRefs.migrate(db: db)
        })
        XCTAssertNotNil(row, "the shared copy was gone by then, so the person's own copy is read once more")
    }
}
