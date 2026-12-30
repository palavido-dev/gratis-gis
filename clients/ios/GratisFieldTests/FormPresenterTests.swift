// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import XCTest
@testable import GratisField

/// A screen opened over a form from a repeat entry must not hand its result to another entry. The form closes the screen
/// when the asking question is gone, and compares entries by their stable ids, not by their place in the list.
@MainActor
final class FormPresenterTests: XCTestCase {
    private func snapshot(ids: [String], visible: [String: Bool] = [:]) -> FormSnapshot {
        var s = FormSnapshot()
        s.entryIds = ["visits": ids]
        for (path, shown) in visible { s.states[path] = QuestionState(path: path, id: path, visible: shown, required: false, readOnly: false) }
        return s
    }

    func testTheSameEntryAtTheSamePlaceIsStillThere() {
        let now = snapshot(ids: ["a", "b"], visible: ["visits[1].photo": true])
        let keys = LateClips.entryKeys(now.entryIds, path: "visits[1].photo")
        XCTAssertTrue(FormPresenter.stillThere(path: "visits[1].photo", keys: keys, in: now))
    }

    func testAnEntryRemovedAboveMeansTheSamePlaceIsAnotherEntry() {
        let before = snapshot(ids: ["a", "b", "c"])
        let keys = LateClips.entryKeys(before.entryIds, path: "visits[1].photo")
        // Entry "a" is removed: place 1 is now "c", not "b". A photo must not go there.
        let after = snapshot(ids: ["b", "c"])
        XCTAssertFalse(FormPresenter.stillThere(path: "visits[1].photo", keys: keys, in: after))
    }

    func testAQuestionThatBecameHiddenIsGone() {
        let before = snapshot(ids: ["a"], visible: ["visits[0].photo": true])
        let keys = LateClips.entryKeys(before.entryIds, path: "visits[0].photo")
        let after = snapshot(ids: ["a"], visible: ["visits[0].photo": false])
        XCTAssertFalse(FormPresenter.stillThere(path: "visits[0].photo", keys: keys, in: after))
    }

    func testAPlainQuestionOutsideAnyRepeatStaysWhileShown() {
        var s = FormSnapshot()
        s.states["plan"] = QuestionState(path: "plan", id: "plan", visible: true, required: false, readOnly: false)
        XCTAssertTrue(FormPresenter.stillThere(path: "plan", keys: [:], in: s))
    }

    func testTheOpenScreenIsClosedWhenItsEntryGoesAndAsksAgainPresentAgain() {
        let presenter = FormPresenter()
        var now = snapshot(ids: ["a", "b"])
        presenter.snapshot = { now }
        presenter.present(fullScreen: true, path: "visits[1].photo") { _ in AnyView(EmptyView()) }
        let first = presenter.current?.id
        XCTAssertNotNil(first)
        now = snapshot(ids: ["b"])
        presenter.formChanged()
        XCTAssertNil(presenter.current, "the screen stayed open after its entry was removed")
        presenter.present(fullScreen: true, path: "visits[0].photo") { _ in AnyView(EmptyView()) }
        XCTAssertNotNil(presenter.current)
        XCTAssertNotEqual(presenter.current?.id, first, "a new ask must be a new presentation")
    }
}
