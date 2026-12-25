// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

enum PickListPlain {
    static func item(_ type: String, _ data: JSONValue?) -> PickListRefs.Fetched { PickListRefs.Fetched(type: type, data: data) }
}

final class PickListHealTests: XCTestCase {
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
        let resolved = try await FormCaptureModel.resolvePickLists(schema, db: db, fetch: { id in id == "p1" ? PickListRefs.Fetched(type: "pick_list", data: list) : nil })
        guard case .array(let qs)? = resolved["questions"] else { return XCTFail("questions") }
        XCTAssertEqual(qs[0]["choices"]?.arrayValue?.count, 1, "the fetched list's choices are in")
        XCTAssertNil(qs[1]["choices"], "a list that could not be had leaves the question without choices")
        let kept = try await db.form(id: PickListRefs.key("p1"))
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
        let resolved = try await FormCaptureModel.resolvePickLists(schema, db: db, fetch: { _ in PickListRefs.Fetched(type: "pick_list", data: list) })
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
}
