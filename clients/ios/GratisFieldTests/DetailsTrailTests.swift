// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class DetailsTrailTests: XCTestCase {
    private let site = DetailsTrail.Step(layerId: "dl/sites", globalId: "s1", title: "SW-03 Outfall")
    private let visit = DetailsTrail.Step(layerId: "dl/visits", globalId: "v1", title: "Visit 12 Nov")

    func testATopRecordHasNoWayBack() {
        XCTAssertNil(DetailsTrail.empty.back)
        XCTAssertNil(DetailsTrail.empty.parentTitle)
    }

    func testBackGoesOneStepUpAndKeepsTheRest() throws {
        // Site, then its Visit, then a Sample opened from the visit.
        let atVisit = DetailsTrail.empty.opening(from: site)
        let atSample = atVisit.opening(from: visit)
        XCTAssertEqual(atSample.parentTitle, "Visit 12 Nov")
        let first = try XCTUnwrap(atSample.back)
        XCTAssertEqual(first.step, visit)
        XCTAssertEqual(first.rest, atVisit, "back at the visit, the way on to the site is still there")
        XCTAssertEqual(first.rest.parentTitle, "SW-03 Outfall")
        let second = try XCTUnwrap(first.rest.back)
        XCTAssertEqual(second.step, site)
        XCTAssertEqual(second.rest, .empty)
        XCTAssertNil(second.rest.back)
    }
}
