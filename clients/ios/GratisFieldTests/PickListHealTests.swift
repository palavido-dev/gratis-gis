// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class PickListHealTests: XCTestCase {
    func testAMissingListIsFetchedAndKeptAndOneThePhoneHoldsIsNotAskedFor() async {
        var asked: [String] = []
        var kept: [String] = []
        let n = await PickListRefs.healMissing(
            ids: ["have", "missing", "gone"],
            have: { $0 == "have" },
            fetch: { id in
                if id == "gone" { return nil }
                return .object(["entries": .array([])])
            },
            store: { id, _ in kept.append(id) })
        asked = kept
        XCTAssertEqual(n, 1)
        XCTAssertEqual(asked, ["missing"])
    }

    func testAListThatNeverAnswersIsLeftMissingAndTheRestStillGo() async {
        var kept: [String] = []
        let n = await PickListRefs.healMissing(
            ids: ["slow", "ok"],
            have: { _ in false },
            fetch: { id in
                if id == "slow" { try? await Task.sleep(nanoseconds: 30_000_000_000); return nil }
                return .object([:])
            },
            store: { id, _ in kept.append(id) },
            timeout: 0.5)
        XCTAssertEqual(n, 1)
        XCTAssertEqual(kept, ["ok"])
    }

    func testTheFormOpensWithAListItFetchedAndWithoutOneItCouldNot() async throws {
        let db = try FieldDatabase()
        let schema: JSONObject = ["questions": .array([
            .object(["id": .string("a"), "type": .string("select-one"), "pickListId": .string("p1")]),
            .object(["id": .string("b"), "type": .string("select-one"), "pickListId": .string("p2")]),
        ])]
        let list: JSONValue = .object(["entries": .array([.object(["code": .string("x"), "label": .string("Ex")])])])
        let resolved = try await FormCaptureModel.resolvePickLists(schema, db: db, fetch: { id in id == "p1" ? list : nil })
        guard case .array(let qs)? = resolved["questions"] else { return XCTFail("questions") }
        XCTAssertEqual(qs[0]["choices"]?.arrayValue?.count, 1, "the fetched list's choices are in")
        XCTAssertNil(qs[1]["choices"], "a list that could not be had leaves the question without choices")
        let kept = try await db.form(id: PickListRefs.key("p1"))
        XCTAssertNotNil(kept, "and it is kept for next time")
    }
}
