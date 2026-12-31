// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class RankingOrderTests: XCTestCase {
    private func question(max: Int? = nil) -> FormQuestion {
        var q = FormQuestion(id: "r", type: "ranking", kind: .ranking, label: "R")
        q.choices = [FormChoice(value: "a", label: "A"), FormChoice(value: "b", label: "B"), FormChoice(value: "c", label: "C")]
        q.maxRanked = max
        return q
    }

    func testARemovedChoiceStaysSoItCanBeTakenOutAndRepeatsGo() {
        XCTAssertEqual(RankingOrder.of(question(), ["c", "zzz", "a", "c"]), ["c", "zzz", "a"])
        XCTAssertFalse(RankingOrder.isChoice(question(), "zzz"))
        XCTAssertTrue(RankingOrder.isChoice(question(), "a"))
        XCTAssertEqual(RankingOrder.remove(RankingOrder.of(question(), ["c", "zzz", "a"]), "zzz"), ["c", "a"])
    }

    func testAnAnswerLongerThanALoweredMaximumStaysWholeAndNothingMoreCanBeAdded() {
        let ranked = RankingOrder.of(question(max: 2), ["a", "b", "c"])
        XCTAssertEqual(ranked, ["a", "b", "c"])
        XCTAssertEqual(RankingOrder.add(question(max: 2), ranked, "a"), ranked)
        XCTAssertEqual(RankingOrder.remove(ranked, "c"), ["a", "b"])
    }

    func testAddingGoesAtTheEndAndStopsAtTheCap() {
        XCTAssertEqual(RankingOrder.add(question(), ["b"], "a"), ["b", "a"])
        XCTAssertEqual(RankingOrder.add(question(), ["b"], "b"), ["b"], "already ranked")
        XCTAssertEqual(RankingOrder.add(question(), ["b"], "x"), ["b"], "not a choice")
        XCTAssertEqual(RankingOrder.add(question(max: 2), ["a", "b"], "c"), ["a", "b"], "the cap")
        XCTAssertEqual(RankingOrder.cap(question()), 3)
        XCTAssertEqual(RankingOrder.cap(question(max: 2)), 2)
    }

    func testMovingAndRemoving() {
        XCTAssertEqual(RankingOrder.move(["a", "b", "c"], from: 1, to: 0), ["b", "a", "c"])
        XCTAssertEqual(RankingOrder.move(["a", "b", "c"], from: 1, to: 2), ["a", "c", "b"])
        XCTAssertEqual(RankingOrder.move(["a", "b"], from: 1, to: 2), ["a", "b"], "past the end")
        XCTAssertEqual(RankingOrder.move(["a", "b"], from: 0, to: -1), ["a", "b"], "before the start")
        XCTAssertEqual(RankingOrder.remove(["a", "b", "c"], "b"), ["a", "c"])
    }

    func testTheAnswerIsTheRankedValuesInOrderAndNothingWhenEmpty() {
        XCTAssertEqual(AnswerCodec.fromChoices(["c", "a"]), .array([.string("c"), .string("a")]))
        XCTAssertNil(AnswerCodec.fromChoices([]))
    }
}
