// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class CollectRowsTests: XCTestCase {
    private func paint(_ renderer: LayerRenderer) -> LayerPaint {
        var p = LayerPaint.plain("#112233")
        p.renderer = renderer
        return p
    }

    private var signs: LayerPaint {
        paint(.uniqueValues(field: "condition", categories: [(value: "Good", color: "#00aa00"), (value: "Poor", color: "#aa0000"), (value: "", color: "#999999")]))
    }

    func testUniqueValuesGiveARowPerClassInTheAuthorsOrder() {
        let rows = CaptureTemplate.rows(dataLayerId: "d", layerKey: "signs", label: "Signs", kind: .point, paint: signs)
        XCTAssertEqual(rows.map(\.rowLabel), ["Good", "Poor", "(empty)"])
        XCTAssertEqual(rows[0].preset, ClassPreset(field: "condition", value: "Good"))
        XCTAssertEqual(rows[1].color, "#aa0000")
        // The empty class starts nothing.
        XCTAssertNil(rows[2].preset)
        XCTAssertEqual(Set(rows.map(\.id)).count, 3)
        XCTAssertTrue(rows.allSatisfy { $0.layerId == "d/signs" })
    }

    func testEveryOtherLayerIsOneRowWithNoPreset() {
        let others: [LayerRenderer] = [.simple, .classBreaks(field: "n", stops: [10], colors: ["#1", "#2"]),
                                       .timeBins(field: "t", boundaries: ["2024-01-01"], binColors: ["#1", "#2"], defaultColor: "#3")]
        for r in others {
            let rows = CaptureTemplate.rows(dataLayerId: "d", layerKey: "k", label: "Layer", kind: .line, paint: paint(r))
            XCTAssertEqual(rows.count, 1)
            XCTAssertNil(rows[0].preset)
            XCTAssertEqual(rows[0].rowLabel, "Layer")
        }
        XCTAssertEqual(CaptureTemplate.rows(dataLayerId: "d", layerKey: "k", label: "Layer", kind: .point, paint: nil).count, 1)
    }

    func testFilterMatchesClassWordsAndLayerNames() {
        let rows = CaptureTemplate.rows(dataLayerId: "d", layerKey: "signs", label: "Sign Inspection", kind: .point, paint: signs)
        XCTAssertEqual(rows.filter { $0.matches("poo") }.map(\.rowLabel), ["Poor"])
        // A layer's name keeps all its classes.
        XCTAssertEqual(rows.filter { $0.matches("inspect") }.count, 3)
        XCTAssertEqual(rows.filter { $0.matches("zzz") }.count, 0)
        XCTAssertEqual(rows.filter { $0.matches("  ") }.count, 3)
    }

    func testPresetTypesTheValueByTheField() {
        XCTAssertEqual(ClassPreset(field: "n", value: "3").typed(fieldType: "integer"), .number(3))
        XCTAssertEqual(ClassPreset(field: "n", value: "2.5").typed(fieldType: "number"), .number(2.5))
        XCTAssertEqual(ClassPreset(field: "n", value: "3").typed(fieldType: "string"), .string("3"))
        XCTAssertEqual(ClassPreset(field: "b", value: "Yes").typed(fieldType: "boolean"), .bool(true))
    }

    func testPresetRoundTripsThroughADraftsAnswers() {
        let p = ClassPreset(field: "condition", value: "Poor")
        XCTAssertEqual(ClassPreset.from(p.json), p)
    }
}
