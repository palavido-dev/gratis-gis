// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class DeleteWarningTests: XCTestCase {
    private func link(_ child: String, rule: String = "delete") -> RelatedLink {
        RelatedLink(dataLayerId: "dl", childLayerKey: child, parentLayerKey: "sites", fkColumn: "site", recordName: "Visit", label: child.capitalized,
                    onParentDelete: rule)
    }

    private func card(_ l: RelatedLink, rows: Int) -> RelatedCard {
        RelatedCard(link: l, rows: (0..<rows).map { RelatedCardRow(globalId: "r\($0)", title: "t", subtitle: nil, pending: false) }, canAdd: true)
    }

    func testAFeatureWithNoRelatedTablesJustAsks() {
        XCTAssertEqual(DeleteWarning.of(cascades: [], cards: []), .plain)
    }

    func testRelatedRecordsAreNamedWithTheirCounts() {
        let visits = link("visits")
        let warning = DeleteWarning.of(cascades: [visits], cards: [card(visits, rows: 3)])
        XCTAssertEqual(warning, .related(tables: [(label: "Visits", count: 3)], unknown: false))
    }

    func testEmptyRelatedTablesNeedNoWarning() {
        let visits = link("visits")
        XCTAssertEqual(DeleteWarning.of(cascades: [visits], cards: [card(visits, rows: 0)]), .plain)
    }

    func testATableThisPhoneCannotCountIsSaidToBeUnknownNotZero() {
        // A live or not downloaded collection builds no cards.
        let warning = DeleteWarning.of(cascades: [link("visits")], cards: [])
        XCTAssertEqual(warning, .related(tables: [], unknown: true))
    }

    func testATableThatBlocksTheDeleteStopsItWhileItHasRecords() {
        let samples = link("samples", rule: "block")
        XCTAssertEqual(DeleteWarning.of(cascades: [samples], cards: [card(samples, rows: 2)]), .blocked(label: "Samples", count: 2))
        // With none it does not block.
        XCTAssertEqual(DeleteWarning.of(cascades: [samples], cards: [card(samples, rows: 0)]), .plain)
    }

    func testBlockingComesBeforeTheListOfWhatGoes() {
        let visits = link("visits")
        let samples = link("samples", rule: "block")
        let warning = DeleteWarning.of(cascades: [visits, samples], cards: [card(visits, rows: 1), card(samples, rows: 4)])
        XCTAssertEqual(warning, .blocked(label: "Samples", count: 4))
    }
}
