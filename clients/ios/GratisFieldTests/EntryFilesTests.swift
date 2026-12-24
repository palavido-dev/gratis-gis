// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// Files in the entries of a repeating group: each entry has an id the files are keyed to, so removing an earlier entry
/// cannot give its files to another one, and the descriptors go into the entry that id names when the record is sent.
final class EntryFilesTests: XCTestCase {
    private func obj(_ text: String) -> JSONObject {
        guard case .object(let o)? = JSONValue.parse(text) else { fatalError("not an object") }
        return o
    }

    private func entry(_ id: String?, _ note: String) -> JSONValue {
        var o: JSONObject = ["note": .string(note)]
        if let id { o["_eid"] = .string(id) }
        return .object(o)
    }

    private var response: JSONObject { ["visits": .array([entry("aaa", "first"), entry("bbb", "second")])] }

    func testAPathBecomesAnEntryKeyAndBack() {
        XCTAssertEqual(EntryIds.keyFor(response, "visits[1].photo"), "visits[~bbb].photo")
        XCTAssertEqual(EntryIds.pathFor(response, "visits[~bbb].photo"), "visits[1].photo")
        XCTAssertEqual(EntryIds.keyFor(response, "photo"), "photo")
        XCTAssertNil(EntryIds.keyFor(["visits": .array([entry(nil, "x")])], "visits[0].photo"))
    }

    func testTheKeyStillNamesTheSameEntryAfterAnEarlierOneIsRemoved() {
        let key = EntryIds.keyFor(response, "visits[1].photo")!
        let after = ResponsePath.removeEntry(response, "visits", 0)
        XCTAssertEqual(EntryIds.pathFor(after, key), "visits[0].photo")
        let first = EntryIds.keyFor(response, "visits[0].photo")!
        XCTAssertNil(EntryIds.pathFor(after, first), "a removed entry's key names nothing")
    }

    func testStripAndCarry() {
        XCTAssertFalse(JSONValue.object(EntryIds.strip(response)).jsonString.contains("_eid"))
        let rebuilt: JSONObject = ["visits": .array([entry(nil, "first"), entry(nil, "second")])]
        XCTAssertEqual(EntryIds.carry(from: response, to: rebuilt), response)
    }

    private func descriptors(_ name: String) -> JSONValue { .array([.object(["name": .string(name), "key": .string("k-\(name)")])]) }

    func testDescriptorsGoToTheEntryTheKeyNames() {
        let out = EntryFiles.place(response, ["visits[~bbb].photo": descriptors("two")])
        guard case .array(let list)? = out["visits"], case .object(let second) = list[1], case .object(let first) = list[0] else { return XCTFail() }
        XCTAssertEqual(second["photo"], descriptors("two"))
        XCTAssertNil(first["photo"])
    }

    func testAKeyStaysWithItsEntryAndFilesOfARemovedEntryAreLeftOut() {
        let withoutFirst: JSONObject = ["visits": .array([entry("bbb", "second")])]
        let placed = EntryFiles.place(withoutFirst, ["visits[~bbb].photo": descriptors("two")])
        guard case .array(let list)? = placed["visits"], case .object(let only) = list[0] else { return XCTFail() }
        XCTAssertEqual(only["photo"], descriptors("two"))
        XCTAssertEqual(EntryFiles.place(response, ["visits[~zzz].photo": descriptors("lost")]), response)
        XCTAssertEqual(EntryFiles.place(response, ["photo": descriptors("top")])["photo"], descriptors("top"))
    }

    // MARK: the session

    private let formText = """
    {"title":"T","questions":[
      {"id":"visits","type":"group","label":"Visits","repeat":{"min":0},"children":[
        {"id":"note","type":"text","label":"Note"},
        {"id":"photo","type":"photo","label":"Photo"}]},
      {"id":"p","type":"photo","label":"P"}
    ]}
    """

    private func session(entryFiles: Bool) throws -> FormSession {
        let engine = try FieldEngine.load(from: Bundle(for: FieldEngine.self))
        return FormSession(schema: obj(formText), engine: FieldEngineFormEngine(engine: engine), entryFiles: entryFiles)
    }

    func testEveryEntryGetsAnIdAndAFilesKeyThatSurvivesRemovingAnEarlierEntry() async throws {
        let s = try session(entryFiles: true)
        var snap = try await s.open([:])
        for _ in 0..<3 { snap = try await s.addEntry(snap, groupPath: "visits") }
        let key = s.entryKey(snap.response, "visits[1].photo")
        XCTAssertTrue(key.hasPrefix("visits[~"), key)
        snap = try await s.set(snap, path: "visits[1].photo", value: AnswerCodec.fromBlobIds(["b2"]))
        XCTAssertEqual(s.entryBlobIds(snap.response, groupPath: "visits", index: 0), [])
        XCTAssertEqual(s.entryBlobIds(snap.response, groupPath: "visits", index: 1), ["b2"])
        snap = try await s.removeEntry(snap, groupPath: "visits", index: 0)
        XCTAssertEqual(EntryIds.pathFor(snap.response, key), "visits[0].photo")
        guard case .valid(_, _, let blobs) = try await s.submit(snap) else { return XCTFail("expected valid") }
        XCTAssertEqual(blobs, ["visits[0].photo": ["b2"]])
    }

    func testTheRecordKeepsEntryIdsAndLeavesTheFileIdsOut() async throws {
        let s = try session(entryFiles: true)
        var snap = try await s.open([:])
        snap = try await s.addEntry(snap, groupPath: "visits")
        snap = try await s.set(snap, path: "visits[0].note", value: .string("x"))
        snap = try await s.set(snap, path: "visits[0].photo", value: AnswerCodec.fromBlobIds(["b1"]))
        snap = try await s.set(snap, path: "p", value: AnswerCodec.fromBlobIds(["t1"]))
        guard case .valid(_, let properties, let blobs) = try await s.submit(snap),
              case .array(let list)? = properties["visits"], case .object(let e) = list[0] else { return XCTFail("expected valid") }
        XCTAssertEqual(e["note"], .string("x"))
        XCTAssertNil(e["photo"])
        XCTAssertNotNil(e["_eid"])
        XCTAssertNil(properties["p"])
        XCTAssertEqual(blobs, ["visits[0].photo": ["b1"], "p": ["t1"]])
    }

    func testADraftFromBeforeEntriesHadIdsOpensWithIdsAndKeepsItsAnswers() async throws {
        let s = try session(entryFiles: true)
        let old = obj(#"{"visits":[{"note":"a"},{"note":"b"}],"p":["t1"]}"#)
        let snap = try await s.open(old)
        guard case .array(let list)? = snap.response["visits"] else { return XCTFail() }
        XCTAssertEqual(list.count, 2)
        XCTAssertTrue(s.entryKey(snap.response, "visits[1].photo").hasPrefix("visits[~"))
        XCTAssertEqual(snap.response["p"], .array([.string("t1")]))
    }

    func testEditingKeepsTheStoredFilesOfAnEntryAndGivesTheEntryAnId() async throws {
        let s = try session(entryFiles: true)
        let stored = obj(#"{"visits":[{"note":"a","photo":[{"name":"x.jpg","key":"k"}]}]}"#)
        let snap = try await s.open(stored)
        guard case .valid(_, let properties, let blobs) = try await s.submit(snap) else { return XCTFail("expected valid") }
        XCTAssertEqual(EntryIds.strip(properties)["visits"], stored["visits"])
        guard case .array(let list)? = properties["visits"], case .object(let e) = list[0] else { return XCTFail("expected an entry") }
        XCTAssertNotNil(e["_eid"])
        XCTAssertTrue(blobs.isEmpty)
    }

    func testOpeningAndSavingWithNoChangeIsNotAnEditJustBecauseEntriesGotIds() async throws {
        let s = try session(entryFiles: true)
        let stored = obj(#"{"visits":[{"note":"a"},{"note":"b"}]}"#)
        let snap = try await s.open(stored)
        guard case .valid(_, let properties, _) = try await s.submit(snap) else { return XCTFail("expected valid") }
        XCTAssertEqual(EntryIds.strip(properties), stored)
        // Nothing but the ids differs, so the edit diff finds no change in the group.
        let changed = EditDiff.changed(original: stored, submitted: EntryIds.strip(properties), isAnswer: { _ in true })
        XCTAssertTrue(changed.isEmpty)
    }

    func testAFileHeldForAnEntryOfAWaitingUpdateIsFoldedIntoThatEntryWhenTheEditOpensAgain() {
        let answers = obj(#"{"visits":[{"_eid":"aaa","note":"a","photo":[{"name":"x.jpg","key":"k"}]},{"_eid":"bbb","note":"b"}]}"#)
        let held = HeldFiles(ids: ["visits[~bbb].photo": ["f1"], "visits[~gone].photo": ["f2"]], names: ["f1": "a.jpg", "f2": "b.jpg"])
        let merged = held.merged(into: answers)
        guard case .array(let list)? = merged["visits"], case .object(let second) = list[1], case .object(let first) = list[0] else { return XCTFail() }
        XCTAssertEqual(second["photo"], .array([.string("f1")]))
        XCTAssertEqual(second["_eid"], .string("bbb"), "the id stays, so the file keeps its entry")
        if case .array(let kept)? = first["photo"] { XCTAssertEqual(kept.count, 1) } else { XCTFail("entry one keeps its stored file") }
    }

    func testAnEditOfARecordNotYetSentKeepsTheEntryIdsItsFilesAreKeyedTo() async throws {
        let s = try session(entryFiles: false)
        let unsent = obj(#"{"visits":[{"_eid":"aaa","note":"a"},{"_eid":"bbb","note":"b"}]}"#)
        var snap = try await s.open(unsent)
        snap = try await s.set(snap, path: "visits[1].note", value: .string("changed"))
        guard case .valid(_, let properties, _) = try await s.submit(snap), case .array(let list)? = properties["visits"],
              case .object(let first) = list[0], case .object(let second) = list[1] else { return XCTFail("expected valid") }
        XCTAssertEqual(first["_eid"], .string("aaa"))
        XCTAssertEqual(second["_eid"], .string("bbb"))
        XCTAssertEqual(second["note"], .string("changed"))
    }

    func testIdsAreFoundAtAnyDepthAndAKeyNamesItsEntries() {
        XCTAssertEqual(EntryIds.all(.object(response)), ["aaa", "bbb"])
        XCTAssertEqual(EntryFiles.idsInKey("visits[~aaa].photo"), ["aaa"])
        XCTAssertEqual(EntryFiles.idsInKey("photo"), [])
    }
}
