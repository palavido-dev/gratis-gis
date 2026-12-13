// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class LayerLegendTests: XCTestCase {
    private func paint(_ renderer: LayerRenderer) -> LayerPaint {
        var p = LayerPaint.plain("#112233")
        p.renderer = renderer
        return p
    }

    func testUniqueValuesListEachCategoryThenOther() {
        let l = LayerLegend.of(paint(.uniqueValues(field: "condition", categories: [(value: "Good", color: "#00aa00"), (value: "Poor", color: "#aa0000")])), otherLabel: "other")
        XCTAssertEqual(l.field, "condition")
        XCTAssertEqual(l.classes.map(\.label), ["Good", "Poor", "other"])
        XCTAssertEqual(l.classes[0].color, "#00aa00")
        XCTAssertNil(l.classes.last?.color)
    }

    func testClassBreaksReadLikeThePortalLegend() {
        let l = LayerLegend.of(paint(.classBreaks(field: "n", stops: [10, 20.5], colors: ["#1", "#2", "#3"])), otherLabel: "other")
        XCTAssertEqual(l.classes.map(\.label), ["< 10", "10 to < 20.5", "\u{2265} 20.5"])
    }

    func testSingleSymbolHasNoClasses() {
        XCTAssertTrue(LayerLegend.of(paint(.simple), otherLabel: "other").classes.isEmpty)
    }

    func testTimeBinsUseTheAuthorsNamesElseTheRange() {
        var p = paint(.timeBins(field: "seen", boundaries: ["2026-01-01", "2026-06-01"], binColors: ["#a", "#b", "#c"], defaultColor: "#d"))
        p.timeBinLabels = ["Old", "", "Recent"]
        XCTAssertEqual(LayerLegend.of(p, otherLabel: "other").classes.map(\.label), ["Old", "2026-01-01 to < 2026-06-01", "Recent"])
    }
}
