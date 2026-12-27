// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class HotspotPointsTests: XCTestCase {
    private func question(max: Int?) -> FormQuestion {
        let cap = max.map { ",\"maxPoints\":\($0)" } ?? ""
        let schema = JSONValue.parse("""
        {"title":"T","questions":[{"id":"h","type":"image-hotspot","label":"Spot","imageUrl":"https://x/p.png"\(cap)}]}
        """)
        guard case .object(let object)? = schema else { fatalError("not an object") }
        return FormModelParser.parse(object).find("h")!
    }

    private typealias P = HotspotPoints.Point

    func testAHotspotIsReadFromItsQuestionWithOnePointAllowedByDefault() {
        XCTAssertEqual(question(max: nil).kind, .imageHotspot)
        XCTAssertEqual(HotspotPoints.limit(question(max: nil)), 1)
        XCTAssertEqual(HotspotPoints.limit(question(max: 3)), 3)
    }

    func testASinglePointIsReplacedByTheNextTap() {
        let q = question(max: 1)
        let one = HotspotPoints.place(q, [], x: 0.2, y: 0.3)
        XCTAssertEqual(one, [P(x: 0.2, y: 0.3)])
        XCTAssertEqual(HotspotPoints.place(q, one, x: 0.7, y: 0.8), [P(x: 0.7, y: 0.8)])
        XCTAssertEqual(HotspotPoints.place(question(max: 0), one, x: 0.5, y: 0.5), [P(x: 0.5, y: 0.5)], "a cap of zero or less behaves as one, as on the web")
    }

    func testMoreThanOnePointAppendsAndKeepsOnlyTheLastOnesPastTheLimit() {
        let q = question(max: 2)
        var pts = HotspotPoints.place(q, [], x: 0.1, y: 0.1)
        pts = HotspotPoints.place(q, pts, x: 0.2, y: 0.2)
        XCTAssertEqual(pts, [P(x: 0.1, y: 0.1), P(x: 0.2, y: 0.2)])
        pts = HotspotPoints.place(q, pts, x: 0.3, y: 0.3)
        XCTAssertEqual(pts, [P(x: 0.2, y: 0.2), P(x: 0.3, y: 0.3)], "the oldest goes, so the numbers shift")
    }

    func testATapOutsideThePictureLandsOnItsEdge() {
        let q = question(max: 1)
        XCTAssertEqual(HotspotPoints.place(q, [], x: -0.2, y: 1.4), [P(x: 0, y: 1)])
        XCTAssertEqual(HotspotPoints.place(q, [], x: .nan, y: .nan), [P(x: 0, y: 0)])
    }

    func testAPointCanBeMovedRemovedAndUndone() {
        let pts = [P(x: 0.1, y: 0.1), P(x: 0.2, y: 0.2), P(x: 0.3, y: 0.3)]
        XCTAssertEqual(HotspotPoints.move(pts, 1, x: 0.9, y: -1)[1], P(x: 0.9, y: 0))
        XCTAssertEqual(HotspotPoints.remove(pts, 1), [P(x: 0.1, y: 0.1), P(x: 0.3, y: 0.3)])
        XCTAssertEqual(HotspotPoints.undo(pts), Array(pts.dropLast()))
        XCTAssertEqual(HotspotPoints.undo([]), [])
    }

    func testTheAnswerIsAListOfXYAndClearingStoresAnEmptyList() {
        XCTAssertEqual(HotspotPoints.toAnswer([P(x: 0.25, y: 0.5)]).jsonString, #"[{"x":0.25,"y":0.5}]"#)
        XCTAssertEqual(HotspotPoints.toAnswer([]), .array([]))
    }

    func testAStoredAnswerFromTheWebIsReadBackAndStrayEntriesAreLeftOut() {
        let stored = JSONValue.parse(#"[{"x":0.1,"y":0.9},{"x":"a","y":1},"nope",{"y":0.2},{"x":0.5,"y":0.5}]"#)
        XCTAssertEqual(HotspotPoints.read(stored), [P(x: 0.1, y: 0.9), P(x: 0.5, y: 0.5)])
        XCTAssertTrue(HotspotPoints.read(nil).isEmpty)
    }
}
