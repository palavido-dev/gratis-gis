// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The stable ids of the entries of repeating groups: kept beside the answers, never in them (Android `EntryIdsTest`).
@MainActor
final class EntryIdsTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")

    private func obj(_ text: String) -> JSONObject { JSONValue.parse(text)?.objectValue ?? [:] }

    private let formText = """
    {"schemaVersion":1,"id":"f","title":"T","questions":[
      {"id":"visits","type":"group","label":"Visits","repeat":{"min":0},"children":[
        {"id":"note","type":"text","label":"Note"},
        {"id":"parts","type":"group","label":"Parts","repeat":{"min":0},"children":[{"id":"memo","type":"audio","label":"Memo"}]}]}
    ]}
    """

    private func session() throws -> FormSession {
        let engine = try FieldEngine.load(from: Bundle(for: FieldEngine.self))
        return FormSession(schema: obj(formText), engine: FieldEngineFormEngine(engine: engine))
    }

    private func entries(_ notes: String...) -> JSONObject {
        ["visits": .array(notes.map { .object(["note": .string($0)]) })]
    }

    // MARK: the ids themselves

    func testFitKeepsGoodIdsInPlaceAndReplacesMissingEmptyAndRepeatedOnes() {
        let fitted = EntryIds.fit(["a", "", "a", "d"], size: 5)
        XCTAssertEqual(fitted[0], "a")
        XCTAssertEqual(fitted[3], "d")
        XCTAssertEqual(fitted.count, 5)
        XCTAssertEqual(Set(fitted).count, 5)
        XCTAssertTrue(fitted.allSatisfy { !$0.isEmpty })
        XCTAssertEqual(EntryIds.fit(["a", "b", "c"], size: 2), ["a", "b"], "extra ids go from the end")
    }

    func testRemovingAnEntryMovesTheIdsOfTheGroupsInsideTheLaterOnesDown() {
        let ids = ["visits": ["a", "b", "c"], "visits[0].parts": ["p0"], "visits[1].parts": ["p1"], "visits[2].parts": ["p2a", "p2b"]]
        let after = EntryIds.afterRemove(ids, groupPath: "visits", index: 1)
        XCTAssertEqual(after["visits"], ["a", "c"])
        XCTAssertEqual(after["visits[0].parts"], ["p0"])
        XCTAssertEqual(after["visits[1].parts"], ["p2a", "p2b"])
        XCTAssertNil(after["visits[2].parts"])
    }

    func testIdsAreStampedBesideAnswersAndStrippedAgain() {
        let answers = entries("one")
        let stamped = EntryIds.stamp(answers, ["visits": ["a"]])
        XCTAssertEqual(EntryIds.read(stamped), ["visits": ["a"]])
        XCTAssertEqual(EntryIds.strip(stamped), answers)
        XCTAssertEqual(EntryIds.read([EntryIds.key: .string("x")]), [:], "nothing readable is read as no ids")
        XCTAssertEqual(EntryIds.stamp(answers, [:]), answers)
    }

    func testAKeptEditKeepsItsIdsAndAnOlderOneReadsAsNone() throws {
        let kept = EditDraft(answers: entries("one"), original: [:], base: "o1", schemaHash: "h", entryIds: ["visits": ["a"]])
        XCTAssertEqual(EditDraft.decode(kept.json)?.entryIds, ["visits": ["a"]])
        let older = #"{"answers":{"visits":[{"note":"one"}]},"original":{},"base":"o1","schemaHash":"h"}"#
        let read = try XCTUnwrap(EditDraft.decode(older))
        XCTAssertEqual(read.entryIds, [:])
        XCTAssertEqual(read.answers, entries("one"))
    }

    // MARK: in the form

    func testOpeningGivesEveryEntryAnIdAndKeepsTheOnesItWasGiven() async throws {
        let s = try session()
        let fresh = try await s.open(entries("one", "two"))
        XCTAssertEqual(fresh.entryIds["visits"]?.count, 2)
        let again = try await s.open(entries("one", "two"), entryIds: ["visits": ["x1", "x2"]])
        XCTAssertEqual(again.entryIds["visits"], ["x1", "x2"])
    }

    func testAnAddedEntryGetsANewIdAndARemovedOneTakesItsIdWithIt() async throws {
        let s = try session()
        var snap = try await s.open(entries("one", "two", "three"), entryIds: ["visits": ["a", "b", "c"]])
        snap = try await s.removeEntry(snap, groupPath: "visits", index: 1)
        XCTAssertEqual(snap.entryIds["visits"], ["a", "c"])
        snap = try await s.addEntry(snap, groupPath: "visits")
        let ids = try XCTUnwrap(snap.entryIds["visits"])
        XCTAssertEqual(Array(ids.prefix(2)), ["a", "c"])
        XCTAssertEqual(Set(ids).count, 3)
        XCTAssertNotEqual(ids[2], "b")
    }

    func testTheControllerKeepsTheIdsThroughTheEnginesRebuildOfTheResponse() async throws {
        let c = FormController(session: try session())
        await c.open(entries("one", "two"), entryIds: ["visits": ["a", "b"]])
        c.removeEntry("visits", index: 0)
        XCTAssertEqual(c.snapshot.entryIds["visits"], ["b"])
        c.addEntry("visits")
        let added = try XCTUnwrap(c.snapshot.entryIds["visits"])
        XCTAssertEqual(added.count, 2)
        XCTAssertEqual(added[0], "b")
        // The engine rebuilds the response after each change; the ids are still there once it has settled.
        c.answer("visits[0].note", .string("changed"))
        try await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(c.snapshot.entryIds["visits"]?.first, "b")
        XCTAssertEqual(c.snapshot.entryIds["visits"]?.count, 2)
    }

    func testTheIdsAreNeverInTheResponseTheSubmitOrTheChangeCheck() async throws {
        let s = try session()
        var snap = try await s.open(entries("one"), entryIds: ["visits": ["secret-id"]])
        snap = try await s.set(snap, path: "visits[0].note", value: .string("changed"))
        snap = try await s.addEntry(snap, groupPath: "visits")
        let text = JSONValue.object(snap.response).jsonString
        XCTAssertFalse(text.contains("secret-id"))
        XCTAssertFalse(text.contains(EntryIds.key))
        XCTAssertFalse(text.contains("_eid"))
        // The same answers with other ids are the same response: ids never make an edit look changed.
        let other = try await s.open(snap.response, entryIds: ["visits": ["zzz", "yyy"]])
        XCTAssertEqual(snap.response, other.response)
        guard case .valid(_, let properties, _) = try await s.submit(snap) else { return XCTFail("expected valid") }
        let sent = JSONValue.object(properties).jsonString
        XCTAssertFalse(sent.contains("secret-id"))
        XCTAssertFalse(sent.contains(EntryIds.key))
    }

    // MARK: where a late recording goes

    func testTheClipGoesIntoItsOwnEntryWhereverThatEntryIsNow() {
        // It began in the second entry ("b"). Then the first was removed and another added: the count is the same.
        let stored = obj(#"{"visits":[{"note":"two"},{"note":"new"}]}"#)
        let r = LateClips.place(stored, storedIds: ["visits": ["b", "n"]], path: "visits[1].memo", counts: ["visits": 2],
                                entryKeys: ["visits": "b"], blobId: "clip")
        guard case .put(let next) = r else { return XCTFail("expected put, got \(r)") }
        XCTAssertEqual(AnswerCodec.toBlobIds(ResponsePath.get(next, "visits[0].memo")), ["clip"])
        XCTAssertTrue(AnswerCodec.toBlobIds(ResponsePath.get(next, "visits[1].memo")).isEmpty)
    }

    func testTheClipGoesNowhereWhenItsEntryWasRemoved() {
        let stored = obj(#"{"visits":[{"note":"one"},{"note":"new"}]}"#)
        let r = LateClips.place(stored, storedIds: ["visits": ["a", "n"]], path: "visits[1].memo", counts: ["visits": 2],
                                entryKeys: ["visits": "b"], blobId: "clip")
        XCTAssertEqual(r, .gone)
    }

    func testStoredAnswersWithoutIdsNeverPickAnEntryByGuess() {
        let stored = obj(#"{"visits":[{"note":"one"},{"note":"two"}]}"#)
        let r = LateClips.place(stored, storedIds: [:], path: "visits[1].memo", counts: ["visits": 2], entryKeys: ["visits": "b"], blobId: "clip")
        XCTAssertEqual(r, .unproven, "a draft saved before ids were kept: the file stays")
    }

    func testIdsThatDoNotMatchTheEntriesThereAreAreNotTrusted() {
        let stored = obj(#"{"visits":[{"note":"one"},{"note":"two"}]}"#)
        let r = LateClips.place(stored, storedIds: ["visits": ["a"]], path: "visits[1].memo", counts: ["visits": 2], entryKeys: ["visits": "b"], blobId: "clip")
        XCTAssertEqual(r, .unproven)
    }

    func testAnEntryInsideAnEntryIsFoundThroughBothIds() {
        let keys = ["visits": "v2", "visits[1].parts": "p3"]
        let moved = obj(#"{"visits":[{"parts":[{"x":"2"},{"x":"3"}]}]}"#)
        let movedIds = ["visits": ["v2"], "visits[0].parts": ["p2", "p3"]]
        guard case .put(let next) = LateClips.place(moved, storedIds: movedIds, path: "visits[1].parts[1].memo", counts: [:], entryKeys: keys, blobId: "clip")
        else { return XCTFail("expected put") }
        XCTAssertEqual(AnswerCodec.toBlobIds(ResponsePath.get(next, "visits[0].parts[1].memo")), ["clip"])
        XCTAssertEqual(LateClips.resolve(moved, storedIds: movedIds, path: "visits[1].parts[1].memo", entryKeys: keys), .at("visits[0].parts[1].memo"))
        // Unmoved, it goes where it began.
        let same = obj(#"{"visits":[{"parts":[{"x":"1"}]},{"parts":[{"x":"2"},{"x":"3"}]}]}"#)
        let sameIds = ["visits": ["v1", "v2"], "visits[0].parts": ["p1"], "visits[1].parts": ["p2", "p3"]]
        XCTAssertEqual(LateClips.resolve(same, storedIds: sameIds, path: "visits[1].parts[1].memo", entryKeys: keys), .at("visits[1].parts[1].memo"))
    }

    func testAQuestionOutsideAnyEntryNeedsNoIds() {
        guard case .put(let next) = LateClips.place(obj(#"{"a":"x"}"#), storedIds: [:], path: "memo", counts: [:], entryKeys: [:], blobId: "clip")
        else { return XCTFail("expected put") }
        XCTAssertEqual(AnswerCodec.toBlobIds(next["memo"]), ["clip"])
    }

    func testEntryKeysNameTheEntryOnEveryGroupOfThePath() {
        let ids = ["visits": ["v1", "v2"], "visits[1].parts": ["p2", "p3"]]
        XCTAssertEqual(LateClips.entryKeys(ids, path: "visits[1].parts[0].memo"), ["visits": "v2", "visits[1].parts": "p2"])
        XCTAssertEqual(LateClips.entryKeys(ids, path: "memo"), [:])
    }

    // MARK: the stored draft and kept edit

    private func draft(_ answers: JSONObject) -> DraftRecord {
        DraftRecord(id: "g1", collectionId: "c", formId: "f", layerKey: "pts", dataLayerId: "dl", responseJson: JSONValue.object(answers).jsonString,
                    updatedAt: "2026-12-26T10:00:00Z", ownerUserId: scope.userId, portal: scope.portal, geometryJson: nil, gpsFixJson: nil)
    }

    private func put(_ db: FieldDatabase, keys: [String: String], lineage: String? = "L") async throws -> FieldDatabase.ClipPlace {
        try await db.addClipToStored(scope: scope, collectionId: "c", dataLayerId: "dl", layerKey: "pts", globalId: "g1",
                                     path: "visits[1].memo", counts: ["visits": 2], entryKeys: keys, lineage: lineage, blobId: "clip")
    }

    func testAStoredDraftTakesTheClipIntoItsEntryByIdAndKeepsTheIds() async throws {
        let db = try FieldDatabase()
        // Entry "b" is the first one now: the entry before it was removed and another added since the recording began.
        let stored = EntryIds.stamp(obj(#"{"visits":[{"note":"two"},{"note":"new"}]}"#), ["visits": ["b", "n"]], lineage: "L")
        try await db.saveDraft(draft(stored))
        let placed = try await put(db, keys: ["visits": "b"])
        XCTAssertEqual(placed, .added)
        let row = try await db.draft(id: "g1")
        let json = JSONValue.parse(row?.responseJson ?? "")?.objectValue ?? [:]
        XCTAssertEqual(AnswerCodec.toBlobIds(ResponsePath.get(json, "visits[0].memo")), ["clip"])
        XCTAssertEqual(EntryIds.read(json), ["visits": ["b", "n"]], "the ids stay with the answers")
    }

    func testAStoredDraftWithoutIdsKeepsTheFileAndIsNotChanged() async throws {
        let db = try FieldDatabase()
        let text = #"{"visits":[{"note":"a"},{"note":"b"}]}"#
        try await db.saveDraft(draft(obj(text)))
        let placed = try await put(db, keys: ["visits": "b"])
        XCTAssertEqual(placed, .keep)
        let row = try await db.draft(id: "g1")
        XCTAssertEqual(row?.responseJson, JSONValue.parse(text)?.jsonString)
    }

    func testAStoredDraftOfAnotherOpeningKeepsTheFileAndIsNotChanged() async throws {
        let db = try FieldDatabase()
        // The recording began under family "L"; the draft holds ids another opening made, and "b" is not among them.
        let text = EntryIds.stamp(obj(#"{"visits":[{"note":"a"},{"note":"b"}]}"#), ["visits": ["y1", "y2"]], lineage: "OTHER")
        try await db.saveDraft(draft(text))
        let placed = try await put(db, keys: ["visits": "b"])
        XCTAssertEqual(placed, .keep)
        let row = try await db.draft(id: "g1")
        XCTAssertEqual(row?.responseJson, JSONValue.object(text).jsonString)
    }

    func testAStoredDraftWhoseEntryWasRemovedHasNowhereToPutIt() async throws {
        let db = try FieldDatabase()
        try await db.saveDraft(draft(EntryIds.stamp(obj(#"{"visits":[{"note":"a"},{"note":"new"}]}"#), ["visits": ["a", "n"]], lineage: "L")))
        let placed = try await put(db, keys: ["visits": "b"])
        XCTAssertEqual(placed, .nowhere)
    }

    func testAKeptEditTakesTheClipByIdAndWithoutIdsKeepsTheFile() async throws {
        let db = try FieldDatabase()
        let editKey = EditDraft.key(scope: scope, collectionId: "c", dataLayerId: "dl", layerKey: "pts", globalId: "g1")
        var kept = EditDraft(answers: obj(#"{"visits":[{"note":"two"},{"note":"new"}]}"#), original: [:], base: "o1", schemaHash: "h",
                             entryIds: ["visits": ["b", "n"]], entryLineage: "L")
        try await db.upsert(FormRecord(id: editKey, schemaJson: kept.json, requiredEngineVersion: nil, cachedAt: "t"))
        let placed = try await put(db, keys: ["visits": "b"])
        XCTAssertEqual(placed, .added)
        guard case .readable(let now) = await EditDraft.read(db: db, key: editKey) else { return XCTFail("kept edit lost") }
        XCTAssertEqual(AnswerCodec.toBlobIds(ResponsePath.get(now.answers, "visits[0].memo")), ["clip"])
        XCTAssertEqual(now.entryIds, ["visits": ["b", "n"]])
        // The same edit kept before ids were stored: the entry cannot be proven.
        kept.entryIds = [:]
        kept.entryLineage = nil
        try await db.upsert(FormRecord(id: editKey, schemaJson: kept.json, requiredEngineVersion: nil, cachedAt: "t"))
        let again = try await put(db, keys: ["visits": "b"])
        XCTAssertEqual(again, .keep)
    }

    // MARK: a form opened again

    func testAFreshOpeningMakesANewFamilyAndStoredIdsKeepTheirs() async throws {
        let s = try session()
        let a = try await s.open(entries("one"))
        let b = try await s.open(entries("one"))
        XCTAssertFalse(a.entryLineage.isEmpty)
        XCTAssertNotEqual(a.entryLineage, b.entryLineage, "every fresh opening is its own family")
        let stored = try await s.open(entries("one", "two"), entryIds: ["visits": ["a", "b"]], lineage: "fam")
        XCTAssertEqual(stored.entryLineage, "fam")
        XCTAssertTrue(stored.entryIdsLoaded, "it was given stored ids")
        XCTAssertFalse(a.entryIdsLoaded, "a fresh opening was given none")
        // The family survives every change of the form, adding and removing included.
        let added = try await s.addEntry(stored, groupPath: "visits")
        XCTAssertEqual(added.entryLineage, "fam")
        XCTAssertTrue(added.entriesChanged)
        let removed = try await s.removeEntry(stored, groupPath: "visits", index: 0)
        XCTAssertEqual(removed.entryLineage, "fam")
        XCTAssertTrue(removed.entriesChanged)
        let typed = try await s.set(stored, path: "visits[0].note", value: .string("x"))
        XCTAssertEqual(typed.entryLineage, "fam")
        XCTAssertFalse(typed.entriesChanged, "typing is not a change of entries")
    }

    func testStoredIdsThatCannotBeTrustedMakeANewFamily() async throws {
        let s = try session()
        // An id missing for an entry, a repeated id, an empty one, ids for entries that are not there, and a group that is not.
        let bad: [[String: [String]]] = [
            ["visits": ["a"]], ["visits": ["a", "a"]], ["visits": ["a", ""]], ["visits": ["a", "b", "c"]],
            ["visits": ["a", "b"], "visits[5].parts": ["z"]],
        ]
        for ids in bad {
            let opened = try await s.open(entries("one", "two"), entryIds: ids, lineage: "fam")
            XCTAssertNotEqual(opened.entryLineage, "fam", "\(ids)")
        }
        let none = try await s.open(entries("one"), entryIds: [:], lineage: "fam")
        XCTAssertNotEqual(none.entryLineage, "fam")
        let unnamed = try await s.open(entries("one"), entryIds: ["visits": ["a"]], lineage: nil)
        XCTAssertFalse(unnamed.entryLineage.isEmpty)
    }

    func testTheFamilyIsStampedBesideTheIdsAndStrippedWithThem() {
        let answers = entries("one")
        let stamped = EntryIds.stamp(answers, ["visits": ["a"]], lineage: "fam")
        XCTAssertEqual(EntryIds.readLineage(stamped), "fam")
        XCTAssertEqual(EntryIds.read(stamped), ["visits": ["a"]])
        XCTAssertEqual(EntryIds.strip(stamped), answers)
        XCTAssertNil(EntryIds.readLineage(answers))
        let kept = EditDraft(answers: answers, original: [:], base: "o", schemaHash: "h", entryIds: ["visits": ["a"]], entryLineage: "fam")
        XCTAssertEqual(EditDraft.decode(kept.json)?.entryLineage, "fam")
    }

    private func snap(_ answers: JSONObject, ids: [String: [String]], lineage: String, changed: Bool = false, loaded: Bool = false) -> FormSnapshot {
        var s = FormSnapshot()
        s.entryIdsLoaded = loaded
        s.response = answers
        s.entryIds = ids
        s.entryLineage = lineage
        s.entriesChanged = changed
        return s
    }

    private func open(_ s: FormSnapshot, _ counts: [String: Int], key: String = "b", lineage: String? = "L") -> LateClips.ClipResult {
        LateClips.placeInOpen(s, path: "visits[1].memo", counts: counts, entryKeys: ["visits": key], lineage: lineage, blobId: "clip")
    }

    func testInTheOwnFamilyAnEntryIsFoundByIdAndOnlyThereCanItBeGone() {
        let gone = snap(obj(#"{"visits":[{"note":"a"},{"note":"new"}]}"#), ids: ["visits": ["a", "n"]], lineage: "L")
        XCTAssertEqual(open(gone, ["visits": 2]), .gone)
        let moved = snap(obj(#"{"visits":[{"note":"two"},{"note":"new"}]}"#), ids: ["visits": ["b", "n"]], lineage: "L")
        guard case .put(let next) = open(moved, ["visits": 2]) else { return XCTFail("expected put") }
        XCTAssertEqual(AnswerCodec.toBlobIds(ResponsePath.get(next, "visits[0].memo")), ["clip"])
    }

    func testRemovingAnEarlierEntryAndAddingOneInTheSameOpeningStillFindsTheEntry() {
        // Same opening: an entry was removed and another added, so the count is the same, and the ids still tell them apart.
        let s = snap(obj(#"{"visits":[{"note":"two"},{"note":"new"}]}"#), ids: ["visits": ["b", "n"]], lineage: "L", changed: true)
        guard case .put(let next) = open(s, ["visits": 2]) else { return XCTFail("expected put") }
        XCTAssertEqual(AnswerCodec.toBlobIds(ResponsePath.get(next, "visits[0].memo")), ["clip"])
        XCTAssertTrue(AnswerCodec.toBlobIds(ResponsePath.get(next, "visits[1].memo")).isEmpty)
    }

    func testAnotherFamilyNeverCallsAnEntryGoneAndPlacesByPositionOnlyWhenNothingMoved() {
        // The edit was never changed, so nothing was stored: the reopened form's ids are another family's.
        let same = snap(obj(#"{"visits":[{"note":"a"},{"note":"b"}]}"#), ids: ["visits": ["x", "y"]], lineage: "M")
        guard case .put(let next) = open(same, ["visits": 2]) else { return XCTFail("the entry is still there, so it goes in by position") }
        XCTAssertEqual(AnswerCodec.toBlobIds(ResponsePath.get(next, "visits[1].memo")), ["clip"])
        let fewer = snap(obj(#"{"visits":[{"note":"a"}]}"#), ids: ["visits": ["x"]], lineage: "M")
        XCTAssertEqual(open(fewer, ["visits": 2]), .unproven)
        // One entry removed and another added in this opening: the count is the same again, and that proves nothing.
        let swapped = snap(obj(#"{"visits":[{"note":"a"},{"note":"new"}]}"#), ids: ["visits": ["x", "z"]], lineage: "M", changed: true)
        XCTAssertEqual(open(swapped, ["visits": 2]), .unproven)
        // A recording with ids but no counts cannot be checked by position.
        XCTAssertEqual(open(same, [:]), .unproven)
    }

    func testThreeOpeningsNeverDeleteAClipWhoseEntryIsStillThere() {
        // A: the recording began under family "A" in entry "b". B changed the record and stored its own ids ("B"). C loaded them.
        // Entry 2 is still there, but position proves nothing once an earlier opening saved: the file is kept, not deleted.
        let c = snap(obj(#"{"visits":[{"note":"a"},{"note":"b"}]}"#), ids: ["visits": ["y1", "y2"]], lineage: "B", loaded: true)
        XCTAssertEqual(open(c, ["visits": 2], lineage: "A"), .unproven)
        // With the form closed, the draft holds B's ids: the file is kept too.
        let stored = obj(#"{"visits":[{"note":"a"},{"note":"b"}]}"#)
        XCTAssertEqual(LateClips.placeStored(stored, storedIds: ["visits": ["y1", "y2"]], storedLineage: "B", lineage: "A", path: "visits[1].memo",
                                             counts: ["visits": 2], entryKeys: ["visits": "b"], blobId: "clip"), .unproven)
    }

    func testAMiddleOpeningThatSwappedAnEntryAndSavedNeverLetsALaterOnePlaceByPosition() {
        // B removed entry "a" and added a new one (the count is still 2) and saved. C loaded B's family: position would put the
        // clip, which began in "b" of A, into whatever is second now.
        let c = snap(obj(#"{"visits":[{"note":"b"},{"note":"new"}]}"#), ids: ["visits": ["y1", "y2"]], lineage: "B", loaded: true)
        XCTAssertEqual(open(c, ["visits": 2], lineage: "A"), .unproven)
    }

    func testARecordingMadeWithoutIdsKeepsTheCountRuleInTheOpenForm() {
        let s = snap(obj(#"{"visits":[{"note":"a"},{"note":"b"}]}"#), ids: [:], lineage: "")
        guard case .put = LateClips.placeInOpen(s, path: "visits[1].memo", counts: ["visits": 2], entryKeys: [:], lineage: nil, blobId: "clip")
        else { return XCTFail("expected put") }
        XCTAssertEqual(LateClips.placeInOpen(s, path: "visits[1].memo", counts: ["visits": 3], entryKeys: [:], lineage: nil, blobId: "clip"), .gone)
    }
}
